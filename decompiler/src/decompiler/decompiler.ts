/**
 * Decompiler: turns DiamondFire templates back into Terracotta source.
 *
 * The output is deliberately literal: every code block becomes one Terracotta statement that
 * compiles back to that same block, so a plot can be moved to Terracotta without changing
 * what it does. Variables are declared as `any` at the top of each code line and cast to the
 * type an action expects (`line x as num`), because DiamondFire variables carry no types.
 */

import * as AD from "../df/actiondump.ts";
import { DFCodeblockName, GameValueTargetType, TargetType } from "../df/constants.ts";
import { Namespace } from "../compiler/namespace/namespace.ts";
import { FunctionDefinition, isFunctionDefinition, ParameterSignature, USE_DEFAULT_RETURN_TYPE } from "../compiler/namespace/definition.ts";
import { MCNote } from "../util/note.ts";
import { TYPE_DOMAIN_ACTIONS, TYPE_DOMAIN_CONDITIONS, CREATE_SELECTION_ACTION_LIST, FILTER_SELECTION_ACTION_LIST, KEYWORDS, DF_PAR_FIELD_TO_TC } from "../data/constants.ts";
import { DF_NBT, dfTypeToTC } from "../df/constants.ts";
import { REPEAT_ACTIONS } from "../compiler/namespace/builtins.ts";
import { decodeTemplate, TemplateJSON } from "./codec.ts";
import * as NBT from "nbtify";

//==========[ public api ]=========\\

export interface DecompiledFile {
    /** path relative to the project folder, using forward slashes */
    path: string;
    contents: string;
    /** the header of the code line, e.g. "playerevent join" */
    header: string;
}

export interface DecompileResult {
    files: DecompiledFile[];
    /** human readable problems; code that could not be converted is also marked with TODO comments */
    warnings: string[];
}

/** Decompile a list of templates (base64 gzip template code, or raw template JSON strings). */
/** id of the item library the decompiler puts custom items into */
export const ITEM_LIBRARY_ID = "plot";
export const ITEM_LIBRARY_PATH = "plot_items.tcil";

/** items collected from all templates; shared so the same item gets the same library id */
class ItemCollector {
    /** snbt (without DF_NBT) + DF_NBT -> library entry id */
    ids = new Map<string, string>();
    entries: { [id: string]: { data: string, version: number } } = {};
    used = new Set<string>();

    add(snbtWithoutDfNbt: string, itemId: string, dfNbt: number): string {
        const key = snbtWithoutDfNbt + "\u0000" + dfNbt;
        const existing = this.ids.get(key);
        if (existing) return existing;
        const base = itemId.replace(/^minecraft:/, "").replace(/[^A-Za-z0-9_]/g, "_") || "item";
        let id = base;
        let n = 2;
        while (this.used.has(id)) id = `${base}_${n++}`;
        this.used.add(id);
        this.ids.set(key, id);
        this.entries[id] = { data: snbtWithoutDfNbt, version: dfNbt };
        return id;
    }
}

export function decompileTemplates(codes: string[]): DecompileResult {
    const result: DecompileResult = { files: [], warnings: [] };
    const items = new ItemCollector();
    const usedPaths = new Set<string>();

    // parameter types of every function and process on the plot, so call arguments can be cast
    const functionParams = new Map<string, { type: string, plural: boolean }[]>();
    for (const code of codes) {
        try {
            const header = decodeTemplate(code).blocks?.[0];
            if (header?.block != "func" && header?.block != "process") continue;
            const params = (header.args?.items ?? [])
                .filter((it: any) => it.item?.id == "pn_el")
                .sort((a: any, c: any) => a.slot - c.slot)
                .map((it: any) => ({ type: DF_PARAM_TYPES[it.item.data?.type] ?? "any", plural: !!it.item.data?.plural }));
            functionParams.set(`${header.block}\u0000${header.data}`, params);
        } catch { /* reported in the main loop */ }
    }
    for (const code of codes) {
        if (code.trim() == "") continue;
        let template: TemplateJSON;
        try {
            template = decodeTemplate(code);
        } catch (e) {
            result.warnings.push(`Could not read a template: ${e}`);
            continue;
        }
        const line = new LineDecompiler(template, items, functionParams);
        const file = line.decompile();
        let path = file.path;
        let n = 2;
        while (usedPaths.has(path.toLowerCase())) {
            path = file.path.replace(/\.tc$/, `_${n++}.tc`);
        }
        usedPaths.add(path.toLowerCase());
        file.path = path;
        result.files.push(file);
        for (const w of line.warnings) result.warnings.push(`${file.header}: ${w}`);
    }
    if (Object.keys(items.entries).length > 0) {
        result.files.push({
            path: ITEM_LIBRARY_PATH,
            header: "item library",
            contents: JSON.stringify({ compilationMode: "item", id: ITEM_LIBRARY_ID, items: items.entries }, null, 2) + "\n",
        });
    }
    return result;
}

//==========[ lookup tables ]=========\\

const BLOCK_IDS: { [id: string]: DFCodeblockName } = {
    "event": DFCodeblockName.PLAYER_EVENT,
    "entity_event": DFCodeblockName.ENTITY_EVENT,
    "game_event": DFCodeblockName.GAME_EVENT,
    "player_action": DFCodeblockName.PLAYER_ACTION,
    "entity_action": DFCodeblockName.ENTITY_ACTION,
    "game_action": DFCodeblockName.GAME_ACTION,
    "set_var": DFCodeblockName.SET_VARIABLE,
    "if_player": DFCodeblockName.IF_PLAYER,
    "if_entity": DFCodeblockName.IF_ENTITY,
    "if_game": DFCodeblockName.IF_GAME,
    "if_var": DFCodeblockName.IF_VARIABLE,
    "else": DFCodeblockName.ELSE,
    "func": DFCodeblockName.FUNCTION,
    "process": DFCodeblockName.PROCESS,
    "call_func": DFCodeblockName.CALL_FUNCTION,
    "start_process": DFCodeblockName.START_PROCESS,
    "repeat": DFCodeblockName.REPEAT,
    "control": DFCodeblockName.CONTROL,
    "select_obj": DFCodeblockName.SELECT_OBJECT,
};

const PLAYER_TARGET_NAMESPACES: { [target: string]: string } = {
    "": "player",
    "Selection": "selected",
    "Default": "default",
    "Killer": "killer",
    "Damager": "damager",
    "Shooter": "shooter",
    "Victim": "victim",
    "AllPlayers": "allPlayers",
};

const ENTITY_TARGET_NAMESPACES: { [target: string]: string } = {
    "": "entity",
    "Selection": "selectedEntity",
    "Default": "defaultEntity",
    "Killer": "killerEntity",
    "Damager": "damagerEntity",
    "Shooter": "shooterEntity",
    "Victim": "victimEntity",
    "Projectile": "projectileEntity",
    "AllEntities": "allEntities",
    "AllMobs": "allMobs",
    "LastEntity": "lastEntity",
};

const HEADER_KEYWORDS: { [id: string]: string } = {
    "event": "playerevent",
    "entity_event": "entityevent",
    "game_event": "gameevent",
};

const SCOPE_KEYWORDS: { [dfScope: string]: string } = {
    "unsaved": "global",
    "saved": "saved",
    "local": "local",
    "line": "line",
};

/** finds which type namespace (num, txt, list...) holds a set variable / if variable action */
function typeNamespaceOf(block: DFCodeblockName, action: string): string | null {
    const table = block == DFCodeblockName.SET_VARIABLE ? TYPE_DOMAIN_ACTIONS : TYPE_DOMAIN_CONDITIONS;
    for (const [ns, list] of Object.entries(table)) {
        if ((list as string[]).includes(action)) return ns;
    }
    return null;
}

interface ResolvedAction {
    /** e.g. "default.sendMessage" */
    callee: string;
    def: FunctionDefinition | null;
}

function lookupMember(ns: string, tcName: string, block: DFCodeblockName, action: string): FunctionDefinition | null {
    const member = Namespace.registry[ns]?.members[tcName];
    if (member && isFunctionDefinition(member) && member.action?.codeblock == block && member.action?.name == action) {
        return member;
    }
    return null;
}

/** Works out the Terracotta function to call for an action block, or null if there is none. */
function resolveAction(block: DFCodeblockName, action: string, target: string): ResolvedAction | null {
    const adAction = AD.actions.get(block)?.[action];
    if (!adAction) return null;
    const tcName = AD.getTCActionName(block, action);
    switch (block) {
        case DFCodeblockName.PLAYER_ACTION:
        case DFCodeblockName.IF_PLAYER: {
            const ns = PLAYER_TARGET_NAMESPACES[target ?? ""];
            if (!ns) return null;
            return { callee: `${ns}.${tcName}`, def: lookupMember(ns, tcName, block, action) };
        }
        case DFCodeblockName.ENTITY_ACTION:
        case DFCodeblockName.IF_ENTITY: {
            const ns = ENTITY_TARGET_NAMESPACES[target ?? ""];
            if (!ns) return null;
            return { callee: `${ns}.${tcName}`, def: lookupMember(ns, tcName, block, action) };
        }
        case DFCodeblockName.GAME_ACTION:
        case DFCodeblockName.IF_GAME: {
            for (const ns of ["game", "event"]) {
                const def = lookupMember(ns, tcName, block, action);
                if (def) return { callee: `${ns}.${tcName}`, def };
            }
            return null;
        }
        case DFCodeblockName.SET_VARIABLE:
        case DFCodeblockName.IF_VARIABLE: {
            const ns = typeNamespaceOf(block, action);
            if (!ns) return null;
            const def = lookupMember(ns, tcName, block, action);
            if (!def) return null;
            return { callee: `${ns}.${tcName}`, def };
        }
    }
    return null;
}

//==========[ value conversion ]=========\\

function quote(s: string): string {
    return '"' + s
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("\n", "\\n")
        .replaceAll("\r", "\\r")
        .replaceAll("\t", "\\t")
        + '"';
}

function isIdentifier(s: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) && !KEYWORDS.includes(s);
}

/** Terracotta name for a variable or function: bare when it's a plain identifier, otherwise quoted. */
function nameToken(s: string): string {
    return isIdentifier(s) ? s : quote(s);
}

function num(n: number | string): string {
    const v = typeof n == "number" ? n : parseFloat(n);
    if (isNaN(v)) return String(n);
    // keep full precision, drop trailing zeros
    let s = String(v);
    if (s.includes("e")) s = v.toFixed(20).replace(/\.?0+$/, "");
    return s;
}

function chopPrefix(s: string, prefix = "minecraft:"): string {
    return s.startsWith(prefix) ? s.substring(prefix.length) : s;
}

//==========[ the per-line decompiler ]=========\\

type Block = any;

/** a block plus, for if/repeat/else blocks, the blocks inside their brackets */
interface Node {
    block: Block;
    children: Node[] | null;
}

class LineDecompiler {
    warnings: string[] = [];
    /** variables to declare as `any` at the top of the line: key = scope + "\u0000" + name */
    declaredVars = new Map<string, { scope: string, name: string }>();
    /** function/process parameters: these are referenced as plain line variables */
    paramNames = new Set<string>();

    constructor(
        public template: TemplateJSON,
        public items: ItemCollector,
        public functionParams: Map<string, { type: string, plural: boolean }[]>,
    ) {}

    /** arguments for a call to a function or process on the plot, cast to its parameter types */
    convertCallArgs(kind: "func" | "process", name: string, items: any[]): string[] {
        const params = this.functionParams.get(`${kind}\u0000${name}`);
        return items.map((item, i) => {
            if (!params || params.length == 0) return this.convertValue(item, null);
            const p = params[Math.min(i, params.length - 1)];
            if (i >= params.length && !p.plural) return this.convertValue(item, null);
            return this.convertValue(item, p.type);
        });
    }

    warn(msg: string) {
        if (!this.warnings.includes(msg)) this.warnings.push(msg);
    }

    decompile(): DecompiledFile {
        const blocks = this.template.blocks ?? [];
        const header = blocks[0];
        if (!header || header.id != "block") {
            this.warn("Template has no header block");
            return { path: "unknown/unknown.tc", header: "unknown", contents: "// could not read this template\n" };
        }

        let headerText: string;
        let path: string;
        const id = header.block;

        if (id in HEADER_KEYWORDS) {
            const block = BLOCK_IDS[id];
            const adEvent = AD.actions.get(block)?.[header.action];
            const tcName = adEvent ? AD.getTCActionName(block, header.action) : header.action;
            if (!adEvent) this.warn(`Unknown event '${header.action}'`);
            if (adEvent?.isLegacy) this.warn(`Event '${header.action}' is legacy and may not compile`);
            const lsCancel = header.attribute == "LS-CANCEL" ? "lscancel " : "";
            headerText = `${lsCancel}${HEADER_KEYWORDS[id]} ${tcName}`;
            const folder = id == "event" ? "player" : id == "entity_event" ? "entity" : "game";
            path = `events/${folder}/${safeFileName(tcName)}.tc`;
        } else if (id == "func" || id == "process") {
            const name: string = header.data ?? "";
            const params = this.convertParams(header);
            const hidden = this.tagOption(header, "Is Hidden");
            if (hidden == "True") this.warn(`'Is Hidden' is on for ${id} '${name}' but Terracotta can't set it; it will be off after recompiling`);
            headerText = `${id == "func" ? "function" : "process"} ${nameToken(name)}${params}`;
            path = `${id == "func" ? "functions" : "processes"}/${safeFileName(name)}.tc`;
        } else {
            this.warn(`Template starts with a '${id}' block instead of an event, function or process`);
            return { path: `unknown/${safeFileName(id)}.tc`, header: id, contents: `// this template starts with a '${id}' block and was not converted\n` };
        }

        this.inferTypes(blocks.slice(1));
        const tree = this.buildTree(blocks.slice(1));
        const body = this.convertNodes(tree, 1);

        const declarations: string[] = [];
        for (const { scope, name } of this.declaredVars.values()) {
            if (scope == "line" && this.paramNames.has(name)) continue;
            declarations.push(`    ${scope} ${nameToken(name)}: any;`);
        }

        const lines = [
            `${headerText} {`,
            ...declarations,
            ...(declarations.length > 0 && body.length > 0 ? [""] : []),
            ...body,
            `}`,
            ``,
        ];
        return { path, header: headerText, contents: lines.join("\n") };
    }

    //==========[ type inference ]=========\\

    /** guessed Terracotta type per variable (key = scope + \0 + name), used to pick signatures */
    varTypes = new Map<string, string>();

    varKey(v: any): string {
        const scope = SCOPE_KEYWORDS[v.data?.scope] ?? "line";
        return scope + "\u0000" + renameTempVarsInText(String(v.data?.name ?? ""));
    }

    /** the type of a value if it can be known without running the code */
    valueType(item: any): string | null {
        if (!item) return null;
        if (item.id == "var") return this.varTypes.get(this.varKey(item)) ?? null;
        if (item.id == "g_val") {
            const gv = AD.gameValues[item.data?.type];
            const t = gv ? dfTypeToTC.get(gv.type) : undefined;
            return t && t.name != "any" ? t.name : null;
        }
        return VALUE_TYPE_OF_ID[item.id] ?? null;
    }

    /** picks the signature that fits the argument count and every argument whose type is known */
    chooseSignature(items: any[], signatures: ParameterSignature[]): ParameterSignature | null {
        if (!signatures || signatures.length == 0) return null;
        const fitsCount = signatures.filter(sig => {
            const required = sig.params.filter(p => !p.optional && !p.plural).length;
            const hasPlural = sig.params.some(p => p.plural);
            return items.length >= required && (hasPlural || items.length <= sig.params.length);
        });
        const candidates = fitsCount.length > 0 ? fitsCount : signatures;
        const passing = candidates.filter(sig => {
            for (let i = 0; i < items.length; i++) {
                const expected = typeName(paramAt(sig, i)?.type);
                const actual = this.valueType(items[i]);
                if (expected && actual && expected != "any" && expected != actual) return false;
            }
            return true;
        });
        if (passing.length == 0) return candidates[0];
        // When a variable's type is unknown and the signatures disagree, don't pick a number
        // signature: Terracotta's optimizer turns number math into %math(), which would break the
        // code if the variable actually holds a vector. Any other signature compiles to the same block.
        const unknownVarPositions = items.map((it, i) => it.id == "var" && this.valueType(it) == null ? i : -1).filter(i => i >= 0);
        if (passing.length > 1 && unknownVarPositions.length > 0) {
            const safe = passing.find(sig => unknownVarPositions.every(i => typeName(paramAt(sig, i)?.type) != "num"));
            if (safe) return safe;
        }
        return passing[0];
    }

    /** splits an action's chest into the variables that receive its result and its real arguments */
    splitReturn(def: FunctionDefinition, items: any[]): { returnItems: any[], argItems: any[] } | null {
        const returnCount = this.returnCount(def);
        if (returnCount == 0) return { returnItems: [], argItems: items };
        const returnItems = def.returnVarsAtEnd ? items.slice(items.length - returnCount) : items.slice(0, returnCount);
        const argItems = def.returnVarsAtEnd ? items.slice(0, items.length - returnCount) : items.slice(returnCount);
        if (returnItems.length != returnCount || returnItems.some(v => v.id != "var")) return null;
        return { returnItems, argItems };
    }

    inferTypes(blocks: Block[]) {
        const setType = (v: any, t: string | null | undefined) => {
            if (!v || v.id != "var" || !t || !CASTABLE_TYPES.has(t)) return;
            const key = this.varKey(v);
            if (!this.varTypes.has(key)) this.varTypes.set(key, t);
        };
        // function parameters
        const header = this.template.blocks[0];
        if (header?.block == "func" || header?.block == "process") {
            for (const p of this.argItems(header).filter(v => v.id == "pn_el")) {
                const t = DF_PARAM_TYPES[p.data?.type];
                if (t) setType({ id: "var", data: { name: p.data.name, scope: "line" } }, t == "var" ? null : t);
            }
        }
        // a few passes so types flow through `a = b` chains
        for (let pass = 0; pass < 3; pass++) {
            for (const b of blocks) {
                if (b.id != "block") continue;
                const items = this.argItems(b);
                if (b.block == "set_var" && b.action == "=" && items.length == 2) {
                    setType(items[0], this.valueType(items[1]));
                    continue;
                }
                const block = BLOCK_IDS[b.block];
                if (!block) continue;
                const resolved = resolveAction(block, b.action, b.target ?? "");
                if (!resolved?.def) continue;
                const split = this.splitReturn(resolved.def, items);
                if (!split) continue;
                if (split.returnItems.length == 1) {
                    const sigTypes = new Set(resolved.def.signatures.map(s => s.params.map(p => typeName(p.type)).join(",")));
                    if (resolved.def.getReturnType === USE_DEFAULT_RETURN_TYPE && sigTypes.size <= 1) {
                        setType(split.returnItems[0], resolved.def.defaultReturnType?.name);
                    } else {
                        // the result type depends on the arguments (e.g. + on numbers or vectors):
                        // only learn it once the arguments' type is known
                        const sig = this.chooseSignature(split.argItems, resolved.def.signatures);
                        const known = split.argItems.map(it => this.valueType(it)).filter(t => t != null);
                        const paramTypes = new Set(sig?.params.map(p => typeName(p.type)));
                        if (known.length > 0 && paramTypes.size == 1 && paramTypes.has(known[0])) setType(split.returnItems[0], known[0]);
                    }
                }
                // arguments: only learn from positions where every signature agrees on the type
                for (let i = 0; i < split.argItems.length; i++) {
                    const it = split.argItems[i];
                    if (it.id != "var") continue;
                    const types = new Set(resolved.def.signatures.map(sig => typeName(paramAt(sig, i)?.type)));
                    if (types.size == 1) setType(it, [...types][0]);
                }
            }
        }
    }

    //==========[ structure ]=========\\

    buildTree(blocks: Block[]): Node[] {
        let i = 0;
        const parse = (): Node[] => {
            const nodes: Node[] = [];
            while (i < blocks.length) {
                const b = blocks[i];
                if (b.id == "bracket" && b.direct == "close") {
                    i++;
                    return nodes;
                }
                if (b.id == "bracket") {
                    // stray open bracket
                    i++;
                    nodes.push({ block: { id: "block", block: "$group" }, children: parse() });
                    continue;
                }
                i++;
                if (blocks[i]?.id == "bracket" && blocks[i].direct == "open") {
                    i++;
                    nodes.push({ block: b, children: parse() });
                } else {
                    nodes.push({ block: b, children: null });
                }
            }
            return nodes;
        };
        return parse();
    }

    convertNodes(nodes: Node[], depth: number): string[] {
        const indent = "    ".repeat(depth);
        const out: string[] = [];
        for (let n = 0; n < nodes.length; n++) {
            const node = nodes[n];
            const b = node.block;
            const id = b.block;

            if (id == "else") {
                // attach to the previous closing brace
                if (out.length > 0 && out[out.length - 1].trim() == "}") {
                    out[out.length - 1] = `${indent}} else {`;
                } else {
                    this.warn("Found an Else block that doesn't follow an If block");
                    out.push(`${indent}/* TODO: stray else */ if (1) {} else {`);
                }
                out.push(...this.convertNodes(node.children ?? [], depth + 1));
                out.push(`${indent}}`);
                continue;
            }

            let opener: string | null = null;
            try {
                opener = this.convertBlock(b, node.children != null);
            } catch (e) {
                this.warn(`Could not convert a '${id}' block (${b.action ?? b.data ?? ""}): ${e instanceof Error ? e.message : e}`);
                opener = null;
            }
            if (opener == null) {
                opener = node.children != null
                    ? `/* TODO: could not convert ${describe(b)} */ if (1) {`
                    : `/* TODO: could not convert ${describe(b)} */`;
            }

            if (node.children != null) {
                out.push(`${indent}${opener}`);
                out.push(...this.convertNodes(node.children, depth + 1));
                out.push(`${indent}}`);
            } else {
                out.push(`${indent}${opener}`);
            }
        }
        return out;
    }

    //==========[ blocks ]=========\\

    /** returns the statement text; for bracketed blocks returns the opening line ending with `{` */
    convertBlock(b: Block, hasChildren: boolean): string | null {
        const id: string = b.block;
        const block = BLOCK_IDS[id];
        const items = this.argItems(b);
        const tags = this.tagItems(b);

        switch (id) {
            case "player_action":
            case "entity_action":
            case "game_action":
            case "set_var":
                return this.convertActionCall(block, b, items, tags);

            case "if_player":
            case "if_entity":
            case "if_game":
            case "if_var": {
                const cond = this.convertCondition(block, b.action, b.target ?? "", items, tags);
                if (cond == null) return null;
                const not = b.attribute == "NOT" ? "!" : "";
                return `if ${not}(${cond}) {`;
            }

            case "call_func": {
                const args = this.convertCallArgs("func", b.data ?? "", items);
                return `call ${quote(b.data ?? "")}(${args.join(", ")});`;
            }

            case "start_process": {
                const args = this.convertCallArgs("process", b.data ?? "", items);
                const named = this.convertTags(DFCodeblockName.START_PROCESS, "dynamic", tags);
                return `start ${quote(b.data ?? "")}(${[...args, ...named].join(", ")});`;
            }

            case "control":
                return this.convertControl(b, items, tags);

            case "repeat":
                return this.convertRepeat(b, items, tags);

            case "select_obj":
                return this.convertSelect(b, items, tags);

            case "$group":
                this.warn("Found brackets without a block before them");
                return null;
        }
        this.warn(`Unknown block type '${id}'`);
        return null;
    }

    convertActionCall(block: DFCodeblockName, b: Block, items: any[], tags: any[]): string | null {
        const action: string = b.action;

        // plain assignment
        if (block == DFCodeblockName.SET_VARIABLE && action == "=" && items.length == 2 && items[0].id == "var" && tags.length == 0) {
            return `${this.convertVariable(items[0])} = ${this.convertValue(items[1], null)};`;
        }

        const resolved = resolveAction(block, action, b.target ?? "");
        if (!resolved || !resolved.def) {
            this.warn(`No Terracotta equivalent found for ${describe(b)}`);
            return null;
        }
        const def = resolved.def;

        // return values: the compiler puts them at the start (or the end) of the chest
        const split = this.splitReturn(def, items);
        if (!split) {
            this.warn(`${describe(b)}: expected variable(s) to store the result in`);
            return null;
        }
        const returnItems = split.returnItems;
        let argItems = split.argItems;

        // set variable actions whose input defaults to the variable being set (e.g. Shift On Axis
        // with no location): Terracotta always wants the input, so pass the variable itself.
        // DiamondFire treats both the same way.
        if (block == DFCodeblockName.SET_VARIABLE && returnItems.length == 1 && selfDefaultsInput(block, action)) {
            const sig = this.chooseSignature(argItems, def.signatures);
            const required = sig ? sig.params.filter(p => !p.optional && !p.plural).length : 0;
            if (argItems.length < required || (sig && !argFitsFirstParam(argItems[0], sig))) {
                argItems = [returnItems[0], ...argItems];
            }
        }

        const args = this.convertArgs(argItems, def.signatures);
        const named = this.convertTags(block, action, tags);
        const call = `${resolved.callee}(${[...args, ...named].join(", ")})`;

        if (returnItems.length > 0) {
            return `${returnItems.map(v => this.convertVariable(v)).join(", ")} = ${call};`;
        }
        return `${call};`;
    }

    returnCount(def: FunctionDefinition): number {
        const t = def.defaultReturnType;
        if (!t || t.name == "void") return 0;
        if (t.name == "multivalue") return (t.data as any)?.types?.length ?? 1;
        return 1;
    }

    convertCondition(block: DFCodeblockName, action: string, target: string, items: any[], tags: any[]): string | null {
        const resolved = resolveAction(block, action, target);
        if (!resolved || !resolved.def) {
            this.warn(`No Terracotta equivalent found for ${toTitle(block)} '${action}'`);
            return null;
        }
        const args = this.convertArgs(items, resolved.def.signatures);
        const named = this.convertTags(block, action, tags);
        return `${resolved.callee}(${[...args, ...named].join(", ")})`;
    }

    /** a condition stored as a sub action (Repeat While, Select By Condition) */
    convertSubCondition(b: Block, items: any[], tags: any[]): string | null {
        let entry = AD.differentiatedActionBlockMap[b.subAction];
        if (!entry) {
            // names that exist on only one if block aren't in the differentiated map
            for (const block of [DFCodeblockName.IF_VARIABLE, DFCodeblockName.IF_GAME, DFCodeblockName.IF_PLAYER, DFCodeblockName.IF_ENTITY]) {
                if (AD.actions.get(block)?.[b.subAction]) { entry = { block, action: b.subAction }; break; }
            }
        }
        if (!entry) {
            this.warn(`Unknown condition '${b.subAction}'`);
            return null;
        }
        const cond = this.convertCondition(entry.block, entry.action, b.target ?? "", items, tags);
        if (cond == null) return null;
        return b.attribute == "NOT" ? `!${cond}` : cond;
    }

    convertControl(b: Block, items: any[], tags: any[]): string | null {
        const action: string = b.action;
        switch (action) {
            case "Return": if (items.length == 0) return "return;"; break;
            case "StopRepeat": return "break;";
            case "Skip": return "continue;";
            case "End": return "endthread;";
            case "EndAllThreads": return "endallthreads;";
        }
        if (action == "Wait" || action == "PrintDebug") {
            const kw = action == "Wait" ? "wait" : "print";
            const def = AD.actions.get(DFCodeblockName.CONTROL)?.[action];
            const args = items.map(v => this.convertValue(v, null));
            const named = this.convertTags(DFCodeblockName.CONTROL, action, tags);
            const all = [...args, ...named];
            if (kw == "wait" && all.length == 0) return "wait;";
            void def;
            return `${kw}(${all.join(", ")});`;
        }
        this.warn(`Control '${action}' is not supported yet`);
        return null;
    }

    convertRepeat(b: Block, items: any[], tags: any[]): string | null {
        const action: string = b.action;
        const named = this.convertTags(DFCodeblockName.REPEAT, action, tags);
        switch (action) {
            case "Forever":
                if (named.length > 0) this.warn("Repeat Forever tags were dropped");
                return "repeat {";
            case "Multiple": {
                // [index var?, amount]
                if (items.length == 1) return `repeat (${this.convertValue(items[0], "num")}) {`;
                if (items.length == 2 && items[0].id == "var") return `repeat (${this.convertVariable(items[0])} to ${this.convertValue(items[1], "num")}) {`;
                return null;
            }
            case "While": {
                const cond = this.convertSubCondition(b, items, tags);
                return cond == null ? null : `while (${cond}) {`;
            }
            case "ForEach": {
                if (items.length < 2 || items[0].id != "var") return null;
                const rest = [this.convertValue(items[1], "list"), ...named];
                if (named.length > 0) return `for (${this.convertVariable(items[0])} of ${this.convertValue(items[1], "list")}; ${named.join(", ")}) {`;
                return `for (${this.convertVariable(items[0])} of ${rest[0]}) {`;
            }
            case "ForEachEntry": {
                if (items.length < 3 || items[0].id != "var" || items[1].id != "var") return null;
                return `for (${this.convertVariable(items[0])}, ${this.convertVariable(items[1])} of ${this.convertValue(items[2], "dict")}) {`;
            }
        }
        // repeat actions used as for-loop iterators: range, grid, adjacent, path, sphere
        for (const [tcName, entry] of Object.entries(REPEAT_ACTIONS)) {
            if (entry.def.action?.name != action) continue;
            if (items.length < 1 || items[0].id != "var") return null;
            const args = this.convertArgs(items.slice(1), entry.def.signatures);
            return `for (${this.convertVariable(items[0])} of ${tcName}(${[...args, ...named].join(", ")})) {`;
        }
        this.warn(`Repeat '${action}' is not supported yet`);
        return null;
    }

    convertSelect(b: Block, items: any[], tags: any[]): string | null {
        const action: string = b.action;
        const tcName = AD.getTCActionName(DFCodeblockName.SELECT_OBJECT, action);
        const keyword = CREATE_SELECTION_ACTION_LIST.includes(action) ? "select"
            : FILTER_SELECTION_ACTION_LIST.includes(action) ? "filter"
            : null;
        if (!keyword) {
            this.warn(`Select Object '${action}' is not supported`);
            return null;
        }
        const named = this.convertTags(DFCodeblockName.SELECT_OBJECT, action, tags);
        const not = b.attribute == "NOT" && !b.subAction ? "!" : "";
        if (b.subAction) {
            const cond = this.convertSubCondition(b, items, []);
            if (cond == null) return null;
            return `${keyword} ${not}${tcName} (${cond})${named.length > 0 ? ` /* TODO tags: ${named.join(", ")} */` : ""};`;
        }
        const args = items.map(v => this.convertValue(v, null));
        return `${keyword} ${not}${tcName}(${[...args, ...named].join(", ")});`;
    }

    //==========[ arguments ]=========\\

    argItems(b: Block): any[] {
        const items: any[] = (b.args?.items ?? []).filter((it: any) => it.item?.id != "bl_tag");
        items.sort((a: any, c: any) => (a.slot ?? 0) - (c.slot ?? 0));
        return items.map((it: any) => it.item);
    }

    tagItems(b: Block): any[] {
        return (b.args?.items ?? []).filter((it: any) => it.item?.id == "bl_tag").map((it: any) => it.item);
    }

    tagOption(b: Block, tagName: string): string | undefined {
        return this.tagItems(b).find(t => t.data?.tag == tagName)?.data?.option;
    }

    /** named arguments for every tag that isn't on its default option */
    convertTags(block: DFCodeblockName, action: string, tags: any[]): string[] {
        const adAction = AD.actions.get(block)?.[action];
        const out: string[] = [];
        for (const t of tags) {
            const tagName: string = t.data?.tag;
            const option: string = t.data?.option;
            const variable = t.data?.variable;
            let tcTag: string | null = null;
            let def: AD.Tag | null = null;
            if (adAction) {
                for (const [tcName, tagDef] of Object.entries(adAction.tcTagMap)) {
                    if (tagDef.name == tagName) { tcTag = tcName; def = tagDef; break; }
                }
            }
            if (!tcTag || !def) {
                this.warn(`Unknown tag '${tagName}' on ${toTitle(block)} '${action}'`);
                continue;
            }
            if (variable) {
                const v = this.convertVariable(variable);
                out.push(option == def.defaultOption ? `${tcTag}=${v}` : `${tcTag}=${v} ?? ${quote(option)}`);
                continue;
            }
            if (option == def.defaultOption) continue;
            out.push(`${tcTag}=${quote(option)}`);
        }
        return out;
    }

    /** converts args, casting variables to the type the matching signature expects */
    convertArgs(items: any[], signatures: ParameterSignature[]): string[] {
        const sig = this.chooseSignature(items, signatures);
        return items.map((item, i) => this.convertValue(item, sig ? typeName(paramAt(sig, i)?.type) : null));
    }

    convertParams(header: Block): string {
        const params = this.argItems(header).filter(v => v.id == "pn_el");
        if (params.length == 0) return "";
        const parts: string[] = [];
        for (const p of params) {
            const d = p.data;
            this.paramNames.add(d.name);
            const type = DF_PARAM_TYPES[d.type] ?? "any";
            let s = `${d.plural ? "..." : ""}${nameToken(d.name)}${d.optional && !d.default_value ? "?" : ""}: ${type}`;
            if (d.default_value) s += ` = ${this.convertValue(d.default_value, null)}`;
            parts.push(s);
        }
        return `(${parts.join(", ")})`;
    }

    //==========[ values ]=========\\

    convertVariable(v: any): string {
        const scope = SCOPE_KEYWORDS[v.data?.scope] ?? "line";
        const name: string = renameTempVarsInText(String(v.data?.name ?? ""));
        const key = scope + "\u0000" + name;
        if (!this.declaredVars.has(key)) this.declaredVars.set(key, { scope, name });
        return `${scope} ${nameToken(name)}`;
    }

    /** @param expected the Terracotta type name the value should have, used to cast variables */
    convertValue(v: any, expected: string | null): string {
        const d = v?.data ?? {};
        switch (v?.id) {
            case "var": {
                const ref = this.convertVariable(v);
                if (expected && CASTABLE_TYPES.has(expected)) {
                    return `(${ref} as ${expected})`;
                }
                return ref;
            }
            case "num": {
                const name = String(d.name ?? "0");
                // plain numbers stay plain unless Terracotta would write them differently (".5" -> "0.5")
                if (/^-?(\d+\.?\d*|\.\d+)$/.test(name) && parseFloat(name).toString() == name) return name;
                // %math(...), %var(...) etc: a number expression literal
                return "n" + quote(renameTempVarsInText(name));
            }
            case "txt":
                return quote(renameTempVarsInText(String(d.name ?? "")));
            case "comp":
                return "s" + quote(renameTempVarsInText(String(d.name ?? "")));
            case "loc": {
                const l = d.loc ?? {};
                const args = [num(l.x ?? 0), num(l.y ?? 0), num(l.z ?? 0)];
                if ((l.pitch ?? 0) != 0 || (l.yaw ?? 0) != 0) args.push(num(l.pitch ?? 0), num(l.yaw ?? 0));
                return `loc(${args.join(", ")})`;
            }
            case "vec":
                return `vec(${num(d.x ?? 0)}, ${num(d.y ?? 0)}, ${num(d.z ?? 0)})`;
            case "snd":
                return this.convertSound(d);
            case "part":
                return this.convertParticle(d);
            case "pot": {
                // keep the name as it is on the plot (legacy names like "Speed" stay legacy)
                const args = [quote(String(d.pot))];
                if ((d.amp ?? 0) != 0 || (d.dur ?? 1000000) != 1000000) {
                    args.push(num((d.amp ?? 0) + 1));
                    if ((d.dur ?? 1000000) != 1000000) args.push(num(d.dur));
                }
                return `pot(${args.join(", ")})`;
            }
            case "item":
                return this.convertItem(String(d.item ?? ""));
            case "g_val":
                return this.convertGameValue(d.type, d.target ?? "");
            case "bucket_var": {
                const args = [quote(d.key ?? ""), quote(d.name ?? "")];
                if (d.namespace_alias) args.push(quote(d.namespace_alias));
                return `bvar(${args.join(", ")})`;
            }
            case "pn_el":
                this.warn("Found a parameter value outside a function header");
                return `/* TODO: parameter ${quote(d.name ?? "")} */ 0`;
            case "hint":
                return "/* hint */";
        }
        this.warn(`Unknown value type '${v?.id}'`);
        return `/* TODO: ${v?.id} value */ 0`;
    }

    convertGameValue(name: string, target: string): string {
        const gv = AD.gameValues[name];
        if (!gv) {
            this.warn(`Unknown game value '${name}'`);
            return `/* TODO: game value ${quote(name)} */ 0`;
        }
        const tcName = AD.getTCGameValueName(name);
        let ns: string | undefined;
        if (gv.targetType == GameValueTargetType.UNTARGETED) {
            ns = Namespace.registry.event?.members[tcName] ? "event" : "game";
        } else if (gv.targetType == GameValueTargetType.TARGETS_ENTITIES) {
            ns = ENTITY_TARGET_NAMESPACES[target];
        } else {
            ns = PLAYER_TARGET_NAMESPACES[target] ?? ENTITY_TARGET_NAMESPACES[target];
        }
        if (!ns || !Namespace.registry[ns]?.members[tcName]) {
            this.warn(`Game value '${name}' with target '${target}' has no Terracotta equivalent`);
            return `/* TODO: game value ${quote(name)} (${target}) */ 0`;
        }
        return `${ns}.${tcName}`;
    }

    convertSound(d: any): string {
        if (d.key !== undefined) {
            const args = [quote(chopPrefix(d.key)), num(d.pitch ?? 1)];
            if ((d.vol ?? 2) != 2) args.push(num(d.vol));
            return `csnd(${args.join(", ")})`;
        }
        const known = AD.sounds[String(d.sound).toLowerCase()] ?? (AD.LEGACY_SND_IDS.has(String(d.sound)) ? { id: d.sound } : undefined);
        if (!known) {
            // not a built-in sound: written with csnd() (raw sound key)
            const args = [quote(String(d.sound))];
            if ((d.pitch ?? 1) != 1 || (d.vol ?? 2) != 2) args.push(num(d.pitch ?? 1));
            if ((d.vol ?? 2) != 2) args.push(num(d.vol));
            return `csnd(${args.join(", ")})`;
        }
        // keep the name as it is on the plot
        const args = [quote(String(d.sound))];
        const pitch = d.pitch ?? 1;
        let pitchArg = num(pitch);
        if (pitch != 0.5 && pitch != 1 && pitch != 2) {
            const note = MCNote.getNoteFromPitch(pitch);
            if (note) pitchArg = quote(note);
        }
        if ((d.vol ?? 2) != 2 || d.variant !== undefined) {
            args.push(pitchArg, num(d.vol ?? 2));
            if (d.variant !== undefined) args.push(quote(d.variant));
        } else if (pitch != 1) {
            args.push(pitchArg);
        }
        return `snd(${args.join(", ")})`;
    }

    convertParticle(d: any): string {
        const fields: { [k: string]: string } = {};
        const p = d.data ?? {};
        const cluster = d.cluster ?? { amount: 1, horizontal: 0, vertical: 0 };
        if (cluster.amount !== 1) fields.amount = num(cluster.amount);
        if (p.rgb !== undefined) fields.color = quote("#" + p.rgb.toString(16).padStart(6, "0"));
        if (p.colorVariation) fields.colorVariation = num(p.colorVariation);
        if (p.rgb_fade !== undefined) fields.fadeColor = quote("#" + p.rgb_fade.toString(16).padStart(6, "0"));
        if (p.material !== undefined) fields.material = quote(String(p.material).toLowerCase());
        if (p.x !== undefined && !(p.x == 1 && p.y == 0 && p.z == 0)) fields.motion = `vec(${num(p.x)}, ${num(p.y ?? 0)}, ${num(p.z ?? 0)})`;
        if (p.motionVariation !== undefined && p.motionVariation != 100) fields.motionVariation = num(p.motionVariation);
        if (p.size !== undefined && p.size !== 1) fields.size = num(p.size);
        if (p.sizeVariation) fields.sizeVariation = num(p.sizeVariation);
        if (p.roll !== undefined && p.roll !== 0) fields.roll = num(p.roll);
        if (p.opacity !== undefined && p.opacity !== 100) fields.opacity = num(p.opacity);
        if (p.power !== undefined && p.power !== 1) fields.power = num(p.power);
        if (p.time !== undefined && p.time !== 20) fields.duration = num(p.time);
        if (p.waterBlocks !== undefined && p.waterBlocks !== 2) fields.waterBlocks = num(p.waterBlocks);
        if (p.burstImpulse !== undefined && p.burstImpulse !== 1.5) fields.burstImpulse = num(p.burstImpulse);
        if (cluster.horizontal !== 0 || cluster.vertical !== 0) {
            fields.spreadHoriz = num(cluster.horizontal);
            fields.spreadVert = num(cluster.vertical);
        }
        const particle = AD.particles[String(d.particle).toLowerCase()];
        // keep the name as it is on the plot (legacy names like "Ash" stay legacy)
        const name = String(d.particle);
        if (particle) {
            // only fields this particle supports; the others are leftovers DF keeps but ignores
            const allowed = new Set(["amount", "spreadHoriz", "spreadVert"]);
            for (const f of particle.fields) if (DF_PAR_FIELD_TO_TC[f]) allowed.add(DF_PAR_FIELD_TO_TC[f]);
            for (const k of Object.keys(fields)) if (!allowed.has(k)) delete fields[k];
        }
        const entries = Object.entries(fields);
        return entries.length > 0
            ? `par(${quote(name)}, ${entries.map(([k, v]) => `${k}=${v}`).join(", ")})`
            : `par(${quote(name)})`;
    }

    convertItem(snbt: string): string {
        let tag: any;
        try {
            tag = NBT.parse(snbt);
        } catch (e) {
            this.warn(`Could not read an item: ${e}`);
            return `/* TODO: item ${quote(snbt)} */ item("stone")`;
        }
        const id = String(tag.id ?? "minecraft:stone");
        const count = Number(tag.count ?? 1);
        const dfNbt = Number(tag.DF_NBT ?? DF_NBT);
        const components = tag.components ?? {};
        const plain = Object.keys(components).length == 0
            && dfNbt == Number(DF_NBT)
            && Object.keys(tag).every(k => ["id", "count", "components", "DF_NBT"].includes(k));
        if (plain) {
            return count == 1 ? `item(${quote(chopPrefix(id))})` : `item(${quote(chopPrefix(id))}, ${count})`;
        }
        // anything with components (names, lore, enchants...) goes into the plot's item library
        delete tag.DF_NBT;
        const libId = this.items.add(NBT.stringify(tag), id, dfNbt);
        return `litem(${quote(ITEM_LIBRARY_ID)}, ${quote(libId)})`;
    }
}

/** function parameter types (DF) -> Terracotta type names */
const DF_PARAM_TYPES: { [dfType: string]: string } = {
    "any": "any",
    "txt": "str",
    "comp": "txt",
    "num": "num",
    "loc": "loc",
    "vec": "vec",
    "snd": "snd",
    "part": "par",
    "pot": "pot",
    "item": "item",
    "var": "var",
    "list": "list",
    "dict": "dict",
};

const CASTABLE_TYPES = new Set(["num", "str", "txt", "loc", "vec", "snd", "par", "pot", "item", "list", "dict"]);

/** type name to cast to for a parameter; for variable parameters (var[dict]) the variable's own type */
function typeName(type: any): string | null {
    if (!type) return null;
    if (type.name == "var") {
        return type.data?.varType?.name ?? null;
    }
    return type.name ?? null;
}

const VALUE_TYPE_OF_ID: { [id: string]: string } = {
    num: "num", txt: "str", comp: "txt", loc: "loc", vec: "vec", snd: "snd", part: "par", pot: "pot", item: "item",
};

/** false when a literal clearly doesn't match the type of the signature's first parameter */
function argFitsFirstParam(item: any, sig: ParameterSignature): boolean {
    const first = sig.params[0];
    if (!item || !first) return true;
    const expected = typeName(first.type);
    const actual = VALUE_TYPE_OF_ID[item.id];
    if (!expected || !actual || expected == "any") return true;
    return expected == actual;
}

/** true if the action's input value is optional and defaults to the variable being set */
function selfDefaultsInput(block: DFCodeblockName, action: string): boolean {
    const adAction = AD.actions.get(block)?.[action];
    const param = adAction?.parameters[1];
    if (!param) return false;
    return param.groups.some(g => g[0] && g[0].optional && g[0].description.includes(" to "));
}

/** Terracotta's compiler names its temporary variables @__TC_TMP_<n>. A plot compiled by Terracotta
 * contains those names, and reusing them would clash with the temporaries of the new compile. */
function renameTempVarsInText(s: string): string {
    return s.replace(/@__TC_TMP_(\d+)/g, "tc_tmp_$1");
}

/** the parameter that the argument at `index` goes into (a plural parameter takes all the rest) */
function paramAt(sig: ParameterSignature, index: number) {
    let p = 0;
    for (let i = 0; i < sig.params.length; i++) {
        if (sig.params[i].plural) return sig.params[i];
        if (p == index) return sig.params[i];
        p++;
    }
    return undefined;
}

function describe(b: Block): string {
    const block = BLOCK_IDS[b.block];
    return `${block ? toTitle(block) : b.block} '${b.action ?? b.data ?? ""}'`;
}

function toTitle(block: string): string {
    return block.toLowerCase().replace(/(^|\s)\w/g, c => c.toUpperCase());
}

function safeFileName(name: string): string {
    const s = name.replace(/[<>:"/\\|?*\u0000-\u001f￿]/g, "_").replace(/[. ]+$/, "").trim();
    return s.length > 0 ? s.substring(0, 100) : "unnamed";
}
