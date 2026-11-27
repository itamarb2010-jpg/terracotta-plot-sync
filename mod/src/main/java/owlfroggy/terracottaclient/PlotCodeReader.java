package owlfroggy.terracottaclient;

import com.google.gson.JsonParser;
import net.minecraft.client.Minecraft;
import net.minecraft.client.player.ClientInput;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.Vec3i;
import net.minecraft.core.component.DataComponents;
import net.minecraft.network.protocol.game.ServerboundPlayerInputPacket;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.player.Input;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import owlfroggy.terracottaclient.api.APIErrorCode;
import owlfroggy.terracottaclient.api.APIServer;
import owlfroggy.terracottaclient.api.message.ErrorResponse;
import owlfroggy.terracottaclient.api.message.impl.ReadPlotCodeA2CRequest;
import owlfroggy.terracottaclient.api.message.impl.ReadPlotCodeC2AResponse;
import owlfroggy.terracottaclient.codespace.CachedTemplate;
import owlfroggy.terracottaclient.gameinterface.TickEndReceiver;

import java.util.ArrayList;
import java.util.NoSuchElementException;
import java.util.function.BiConsumer;

/**
 * Reads the code of every template on the plot (used by "Sync Plot From Minecraft").
 *
 * For each code line found by the plot scan it flies next to the line's first block, sneak-right-clicks
 * it with an empty hand (DiamondFire then gives a template item of that line), reads the template data
 * off the item and removes the item again. The player shouldn't touch anything while this runs.
 */
public class PlotCodeReader extends Manager implements TickEndReceiver {
    private enum State { IDLE, MOVING, WAITING_FOR_ITEM }

    private static final String MOVEMENT_ID = "READ_PLOT_CODE";
    /** ticks to wait for DiamondFire to hand over the template before clicking again */
    private static final int RETRY_TICKS = 10;
    private static final int MAX_TRIES = 6;

    private State state = State.IDLE;
    private final ArrayList<CachedTemplate> queue = new ArrayList<>();
    private final ArrayList<String> templates = new ArrayList<>();
    private final ArrayList<String> failed = new ArrayList<>();
    private CachedTemplate current = null;
    private int ticksWaiting = 0;
    private int tries = 0;
    private ItemStack savedHotbarItem = ItemStack.EMPTY;
    private BiConsumer<ArrayList<String>, ArrayList<String>> completionCallback;

    public boolean isReading() {
        return state != State.IDLE;
    }

    /** starts reading every template; the pending ReadPlotCodeA2CRequest is answered when done */
    public void start() {
        start((result, missed) -> APIServer.resolvePendingRequests(r -> r instanceof ReadPlotCodeA2CRequest
            ? new ReadPlotCodeC2AResponse(result, missed)
            : null));
    }

    /** starts reading every template and passes the results to the supplied callback */
    public void start(BiConsumer<ArrayList<String>, ArrayList<String>> completionCallback) {
        this.completionCallback = completionCallback;
        queue.clear();
        templates.clear();
        failed.clear();
        queue.addAll(TCClient.DF_STATE.templatesByLocation.values());
        if (queue.isEmpty()) {
            finish();
            return;
        }
        savedHotbarItem = TCClient.MCI.player.getInventory().getItem(0).copy();
        MsgHelper.safeTCMessage(net.minecraft.network.chat.Component.literal(
            "Reading " + queue.size() + " code lines for Terracotta. Don't move until it's done."
        ));
        next();
    }

    public void abort() {
        if (state == State.IDLE) return;
        TCClient.MOVEMENT_MANAGER.stopMovement(MOVEMENT_ID);
        state = State.IDLE;
        restoreHotbar();
        APIServer.resolvePendingRequests(r -> r instanceof ReadPlotCodeA2CRequest
            ? new ErrorResponse(APIErrorCode.GENERIC_ERROR, "Reading the plot was stopped before it finished")
            : null);
    }

    private void next() {
        if (queue.isEmpty()) {
            finish();
            return;
        }
        // nearest line first so the flight path stays short
        Vec3 playerPos = TCClient.MCI.player.position();
        CachedTemplate nearest = null;
        double best = Double.MAX_VALUE;
        for (CachedTemplate t : queue) {
            double d = Utils.toVec3d(TCClient.DF_STATE.toWorldSpace(t.plotSpacePos)).distanceTo(playerPos);
            if (d < best) { best = d; nearest = t; }
        }
        queue.remove(nearest);
        current = nearest;
        tries = 0;
        state = State.MOVING;
        TCClient.MOVEMENT_MANAGER.setMovementDestination(
            Utils.toVec3d(current.plotSpacePos).add(new Vec3(0.5, 2.2, 0.5)),
            MOVEMENT_ID
        );
    }

    private void finish() {
        state = State.IDLE;
        current = null;
        restoreHotbar();
        TCClient.MOVEMENT_MANAGER.stopMovement(MOVEMENT_ID);
        final ArrayList<String> result = new ArrayList<>(templates);
        final ArrayList<String> missed = new ArrayList<>(failed);
        MsgHelper.safeTCMessage(net.minecraft.network.chat.Component.literal(
            "Read " + result.size() + " code lines" + (missed.isEmpty() ? "." : " (" + missed.size() + " could not be read).")
        ));
        if (completionCallback != null) completionCallback.accept(result, missed);
        completionCallback = null;
    }

    private void restoreHotbar() {
        if (TCClient.MCI.player == null) return;
        Utils.setItemInSlot(0, savedHotbarItem, true);
        savedHotbarItem = ItemStack.EMPTY;
    }

    @Override
    public void onTickEnd(Minecraft client) {
        if (state == State.IDLE || client.player == null) return;
        if (TCClient.DF_STATE.getMode() != DFState.Mode.DEV) {
            abort();
            return;
        }

        switch (state) {
            case MOVING -> {
                Vec3 goal = TCClient.DF_STATE.toWorldSpace(Utils.toVec3d(current.plotSpacePos).add(new Vec3(0.5, 2.2, 0.5)));
                if (!TCClient.MOVEMENT_MANAGER.isMoving() && goal.distanceTo(client.player.position()) < 1.5) {
                    clickLine(client);
                    state = State.WAITING_FOR_ITEM;
                    ticksWaiting = 0;
                } else if (!TCClient.MOVEMENT_MANAGER.isMoving()) {
                    TCClient.MOVEMENT_MANAGER.setMovementDestination(
                        Utils.toVec3d(current.plotSpacePos).add(new Vec3(0.5, 2.2, 0.5)),
                        MOVEMENT_ID
                    );
                }
            }
            case WAITING_FOR_ITEM -> {
                Inventory inv = client.player.getInventory();
                for (int slot = 0; slot < inv.getContainerSize(); slot++) {
                    String code = templateCode(inv.getItem(slot));
                    if (code == null) continue;
                    templates.add(code);
                    Utils.setItemInSlot(slot, new ItemStack(Items.AIR), true);
                    next();
                    return;
                }
                ticksWaiting++;
                if (ticksWaiting >= RETRY_TICKS) {
                    tries++;
                    if (tries >= MAX_TRIES) {
                        failed.add(current.id.type() + " " + current.id.name());
                        next();
                    } else {
                        clickLine(client);
                        ticksWaiting = 0;
                    }
                }
            }
        }
    }

    /** sneak + right click the line's first block with an empty hand: DF gives its template */
    private void clickLine(Minecraft client) {
        client.player.getInventory().setSelectedSlot(0);
        Utils.setItemInSlot(0, ItemStack.EMPTY, true);

        var options = client.options;
        Input sneak = new Input(
            options.keyUp.isDown(), options.keyDown.isDown(), options.keyLeft.isDown(), options.keyRight.isDown(),
            options.keyJump.isDown(), true, options.keySprint.isDown()
        );
        Input unsneak = new Input(
            options.keyUp.isDown(), options.keyDown.isDown(), options.keyLeft.isDown(), options.keyRight.isDown(),
            options.keyJump.isDown(), options.keyShift.isDown(), options.keySprint.isDown()
        );
        Vec3i worldPos = TCClient.DF_STATE.toWorldSpace(current.plotSpacePos);
        BlockPos pos = Utils.toBlockPos(worldPos);
        client.getConnection().send(new ServerboundPlayerInputPacket(sneak));
        client.gameMode.useItemOn(client.player, InteractionHand.MAIN_HAND, new BlockHitResult(Vec3.atCenterOf(pos), Direction.UP, pos, false));
        client.getConnection().send(new ServerboundPlayerInputPacket(unsneak));
    }

    /** the base64 template code on a DiamondFire template item, or null; ignores Terracotta's own items */
    private static String templateCode(ItemStack item) {
        if (item == null || item.isEmpty()) return null;
        try {
            var tag = item.get(DataComponents.CUSTOM_DATA).copyTag();
            if (tag.contains("terracotta_metadata")) return null;
            String json = tag.getCompound("PublicBukkitValues").get().getString("hypercube:codetemplatedata").get();
            return JsonParser.parseString(json).getAsJsonObject().get("code").getAsString();
        } catch (NoSuchElementException | NullPointerException | IllegalStateException | UnsupportedOperationException e) {
            return null;
        }
    }
}
