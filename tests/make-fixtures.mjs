// Generates the ComfyUI workflow fixtures (API format + a UI-format save) used by the tests.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
fs.mkdirSync(dir, { recursive: true });
const wf = {
  "3": { class_type: "KSampler", inputs: { seed: 123, steps: 12, cfg: 6.5, sampler_name: "euler", scheduler: "karras", denoise: 1, model: ["4", 0], positive: ["16", 0], negative: ["17", 0], latent_image: ["5", 0] }, _meta: { title: "KSampler" } },
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "dreamshaper_8.safetensors" }, _meta: { title: "Load Checkpoint" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 768, batch_size: 1 }, _meta: { title: "Empty Latent Image" } },
  "16": { class_type: "CLIPTextEncode", inputs: { text: "a lighthouse at dusk, oil painting", clip: ["4", 1] }, _meta: { title: "CLIP Text Encode (Prompt)" } },
  "17": { class_type: "CLIPTextEncode", inputs: { text: "lowres, watermark", clip: ["4", 1] }, _meta: { title: "CLIP Text Encode (Prompt)" } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] }, _meta: { title: "VAE Decode" } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "Imported", images: ["8", 0] }, _meta: { title: "Save Image" } },
};
fs.writeFileSync(path.join(dir, "workflow-api.json"), JSON.stringify(wf, null, 2));
fs.writeFileSync(path.join(dir, "workflow-ui.json"), JSON.stringify({ last_node_id: 9, nodes: [{ id: 3, type: "KSampler" }], links: [] }));
console.log("fixtures written to", dir);
