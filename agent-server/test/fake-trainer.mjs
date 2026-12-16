#!/usr/bin/env node
// Stands in for "python sd-scripts/(sdxl_)train_network.py …": checks the decrypted dataset, prints tqdm-style progress,
// writes a sample picture and the .safetensors. FAKE_TRAINER_LOG gets a JSON report; FAKE_TRAINER_MS sets the run time.
import fs from "node:fs";
import path from "node:path";
const argv = process.argv.slice(2).filter((a) => a !== "-u");
const script = argv[0];
const opt = Object.fromEntries(argv.slice(1).filter((a) => a.startsWith("--")).map((a) => { const i = a.indexOf("="); return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)]; }));
const data = opt.train_data_dir, out = opt.output_dir;
const sub = fs.readdirSync(data)[0];
const files = fs.readdirSync(path.join(data, sub));
const caps = files.filter((f) => f.endsWith(".txt")).map((f) => fs.readFileSync(path.join(data, sub, f), "utf8"));
const imgs = files.filter((f) => !f.endsWith(".txt"));
const report = { script: path.basename(script), opt, sub, files: imgs, images: imgs.length, captions: caps.length, sampleCaption: caps[0] || "", dataDir: data, pid: process.pid };
if (process.env.FAKE_TRAINER_LOG) fs.writeFileSync(process.env.FAKE_TRAINER_LOG, JSON.stringify(report));
const total = 40, ms = Number(process.env.FAKE_TRAINER_MS || 800);
let step = 0;
console.log("prepare dataset"); console.log(`epoch 1/${opt.max_train_epochs}`);
const t = setInterval(() => {
  step += 4;
  process.stderr.write(`steps:  ${Math.round((step / total) * 100)}%|███     | ${step}/${total} [00:0${Math.min(9, step / 4)}<00:0${Math.max(0, 9 - step / 4)},  4.00it/s, avr_loss=0.${100 - step}]\r`);
  if (step === 20 && opt.sample_prompts) { fs.mkdirSync(path.join(out, "sample"), { recursive: true }); fs.writeFileSync(path.join(out, "sample", "s_000020.png"), Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5d50000000049454e44ae426082", "hex")); }
  if (step >= total) {
    clearInterval(t);
    if (process.env.FAKE_TRAINER_FAIL) { console.error("torch.OutOfMemoryError: CUDA out of memory."); process.exit(1); }
    const hdr = Buffer.from(JSON.stringify({ __metadata__: { ss_output_name: opt.output_name, ss_base_model_version: script.includes("sdxl") ? "sdxl_base_v1-0" : "sd_v1", ss_network_dim: String(opt.network_dim) } }));
    const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hdr.length));
    fs.writeFileSync(path.join(out, opt.output_name + ".safetensors"), Buffer.concat([len, hdr]));
    console.log("model saved."); process.exit(0);
  }
}, ms / 10);
