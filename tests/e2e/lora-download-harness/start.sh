#!/bin/bash
# Usage: R=/path/to/repo H=/workspace/lmweb-dl-tests tests/e2e/lora-download-harness/start.sh
#   then  node tests/e2e/lora-download.cjs mobile|desktop|nostorage   (SITE/HELPER/CIVITAI default to the ports below)
# Servers: site 9696 (the repo at $R), fake LM 9692 (bug-pass fake), mock ComfyUI 9689, mock Civitai/HF 9690, helper 9691 (token modes-token).
# The library starts with ONE LoRA (add_detail), so "Pixel Hero" (Civitai model 101) is not installed.
H=${H:-/workspace/lmweb-dl-tests}; mkdir -p $H; cd $H
R=${R:-/workspace/lmweb-dl}; M=/workspace/lmweb-modes-tests
pkill -f "server.js --port 9691"; pkill -f "http.server 9696"; pkill -f "fakelm.cjs.*9692"; pkill -f "mock-comfy.mjs 9689"; pkill -f "mock-civitai.mjs 9690"; [ -f fakelm.pid ] && kill $(cat fakelm.pid) 2>/dev/null; sleep 0.5
rm -rf home comfy; mkdir -p home/loras home/ws
R=$R node -e '
import(process.env.R + "/agent-server/test/mock-civitai.mjs").then((m) => {
  require("fs").writeFileSync("home/loras/add_detail.safetensors", m.makeSafetensors({ ss_tag_frequency: JSON.stringify({ "5_detail": { detailed: 30, intricate: 12 } }), ss_base_model_version: "sd_v1" }, ["lora_te_text_model_encoder_layers_0_x", "lora_unet_down_blocks_0_y"], 4096));
  process.exit(0);
});'
python3 -c "import json; c=json.load(open('$M/helper-home/config.json')); c.pop('comfyVault',None); c['workspaceRoots']=['$H/home/ws']; c['loras']={'dir':'$H/home/loras'}; c['sillytavern']={'autostart':False}; c['comfyuiUrl']='http://127.0.0.1:9689'; c['allowedOrigins']=list(set(c.get('allowedOrigins',[])+['http://localhost:9696'])); json.dump(c,open('home/config.json','w'))"
(cd $R && setsid nohup python3 -m http.server 9696 --bind 127.0.0.1 > $H/site.log 2>&1 &)
PORT=9692 setsid nohup node $R/tests/e2e/bugpass-harness/fakelm.cjs > fakelm.log 2>&1 & echo $! > fakelm.pid
setsid nohup node $R/agent-server/test/mock-comfy.mjs 9689 $H/comfy > comfy.log 2>&1 &
setsid nohup node $R/agent-server/test/mock-civitai.mjs 9690 > civitai.log 2>&1 &
LMW_CIVITAI_BASE=http://127.0.0.1:9690 LMW_HF_BASE=http://127.0.0.1:9690 LMW_LORA_TEST_HOSTS=127.0.0.1:9690 LMW_LORA_DL_BACKOFF_MS=300 setsid nohup node $R/agent-server/server.js --port 9691 --config $H/home/config.json --lmstudio-url http://127.0.0.1:9692 --comfyui-url http://127.0.0.1:9689 --origin http://localhost:9696 --no-sillytavern > helper.log 2>&1 &
sleep 3; ss -ltn | grep -E ":(9696|9692|9689|9690|9691)\b"
