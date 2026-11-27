import * as fflate from "fflate";

/** One DiamondFire template: the JSON inside a template item's code data. */
export interface TemplateJSON {
    blocks: any[];
}

/** Decode DiamondFire template code (base64 of gzipped JSON) into its JSON. */
export function decodeTemplate(code: string): TemplateJSON {
    code = code.trim();
    // template data copied from an item is sometimes wrapped in JSON: {"code":"H4sI..."}
    if (code.startsWith("{")) {
        const parsed = JSON.parse(code);
        if (typeof parsed.code == "string") code = parsed.code;
        else if (Array.isArray(parsed.blocks)) return parsed;
    }
    const binary = atob(code);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const json = new TextDecoder().decode(fflate.gunzipSync(bytes));
    return JSON.parse(json);
}
