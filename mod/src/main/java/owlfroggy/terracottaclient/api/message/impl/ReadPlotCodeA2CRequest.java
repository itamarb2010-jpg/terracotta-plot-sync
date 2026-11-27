package owlfroggy.terracottaclient.api.message.impl;

import com.google.gson.JsonObject;
import owlfroggy.terracottaclient.api.Permission;
import owlfroggy.terracottaclient.api.RequestMethod;
import owlfroggy.terracottaclient.api.message.Request;

/** Asks the client to read the code of every template on the plot. */
public class ReadPlotCodeA2CRequest extends Request {
    public ReadPlotCodeA2CRequest() {
        super(RequestMethod.READ_PLOT_CODE, Permission.EDIT_CODE);
    }

    public static ReadPlotCodeA2CRequest parse(JsonObject message, JsonObject data) {
        return new ReadPlotCodeA2CRequest();
    }
}
