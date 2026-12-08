#!/bin/bash
# Usage: R=/path/to/repo H=/workspace/lmweb-bugs-tests tests/e2e/bugpass-harness/start.sh   then  SITE=http://localhost:8596/ HELPER=http://localhost:8990 node tests/e2e/sweep.cjs mobile-slow
# Bug-pass servers: site 8596 (the repo clone at $R), fake LM 1590, mock ComfyUI 8589, mock Civitai 8590, helper 8990 (token modes-token)
H=${H:-/workspace/lmweb-bugs-tests}; mkdir -p $H; cd $H
R=${R:-/workspace/lmstudio-web}; M=/workspace/lmweb-modes-tests
pkill -f "server.js --port 8990" ; pkill -f "http.server 8596"; pkill -f "bugpass-harness/fakelm.cjs"; pkill -f "mock-comfy.mjs 8589"; pkill -f "mock-civitai.mjs 8590"; sleep 0.5
rm -rf home comfy; mkdir -p home/loras/styles home/ws
R=$R timeout 20 node -e '
import(""+process.env.R+"/agent-server/test/mock-civitai.mjs").then(async (m) => {
  const fs = require("fs");
  const s = await m.startMockCivitai(0);
  fs.writeFileSync("home/loras/pixel_art.safetensors", s.files["1001"]);
  fs.writeFileSync("home/loras/add_detail.safetensors", m.makeSafetensors({ ss_tag_frequency: JSON.stringify({ "5_detail": { "detailed": 30, "intricate": 12 } }), ss_base_model_version: "sd_v1" }, ["lora_te_text_model_encoder_layers_0_x", "lora_unet_down_blocks_0_y"], 4096));
  await s.close(); process.exit(0);
});'
python3 -c "import json; c=json.load(open('$M/helper-home/config.json')); c.pop('comfyVault',None); c['workspaceRoots']=['$H/home/ws']; c['loras']={'dir':'$H/home/loras'}; c['sillytavern']={'autostart':False}; c['comfyuiUrl']='http://127.0.0.1:8589'; c['allowedOrigins']=list(set(c.get('allowedOrigins',[])+['http://localhost:8596'])); json.dump(c,open('home/config.json','w'))"
(cd $R && setsid nohup python3 -m http.server 8596 --bind 127.0.0.1 > $H/site.log 2>&1 &)
PORT=1590 setsid nohup node $R/tests/e2e/bugpass-harness/fakelm.cjs > fakelm.log 2>&1 &
setsid nohup node $R/agent-server/test/mock-comfy.mjs 8589 $H/comfy > comfy.log 2>&1 &
setsid nohup node $R/agent-server/test/mock-civitai.mjs 8590 > civitai.log 2>&1 &
LMW_CIVITAI_BASE=http://127.0.0.1:8590 LMW_HF_BASE=http://127.0.0.1:8590 LMW_LORA_TEST_HOSTS=127.0.0.1:8590 setsid nohup node $R/agent-server/server.js --port 8990 --config $H/home/config.json --lmstudio-url http://127.0.0.1:1590 --comfyui-url http://127.0.0.1:8589 --origin http://localhost:8596 --no-sillytavern > helper.log 2>&1 &
sleep 3; ss -ltn | grep -E ":(8596|1590|8589|8590|8990)\b"
