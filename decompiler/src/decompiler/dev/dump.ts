// Dev helper: decode a compiled project JSON (compile --project X --outmode json --includemeta) to readable JSON.
// usage: deno run --allow-read --allow-write src/decompiler/dev/dump.ts <in.json> <out.json>
import { decodeTemplate } from "../codec.ts";
const corpus = JSON.parse(await Deno.readTextFile(Deno.args[0]));
const out: any = {};
for (const [k, v] of Object.entries(corpus)) { if (k == "errors") continue; for (const [name, code] of Object.entries(v as any)) out[k + ":" + name] = decodeTemplate(code as string); }
await Deno.writeTextFile(Deno.args[1], JSON.stringify(out, null, 1));
console.log(Object.keys(out).length, "templates");
