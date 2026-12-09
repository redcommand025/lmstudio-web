#!/bin/bash
# Usage: R=/path/to/repo H=/workspace/lmweb-createlora-tests tests/e2e/lora-create-harness/start.sh
#   then  node tests/e2e/lora-create.cjs mobile|desktop|nostorage
# Servers: site 9896 (the repo at $R), fake LM 9892 (bug-pass fake), mock ComfyUI 9889, mock e621 + Rule34 9890
# (agent-server/test/mock-booru.mjs, real JPEGs), helper 9891 (token modes-token) with the fake kohya trainer
# (agent-server/test/fake-trainer.mjs) and two checkpoints (Pony / SD 1.5) next to the loras folder.
H=${H:-/workspace/lmweb-createlora-tests}; mkdir -p $H; cd $H
R=${R:-/workspace/lmweb-createlora}; M=/workspace/lmweb-modes-tests
pkill -f "server.js --port 9891"; pkill -f "http.server 9896"; pkill -f "mock-comfy.mjs 9889"; pkill -f "mock-booru.mjs 9890"; [ -f fakelm.pid ] && kill $(cat fakelm.pid) 2>/dev/null; sleep 0.5
rm -rf home comfy; mkdir -p home/models/loras home/models/checkpoints home/ws home/sd-scripts
touch home/sd-scripts/train_network.py home/sd-scripts/sdxl_train_network.py
node -e '
const fs=require("fs");
const mk=(k)=>{const h=Buffer.from(JSON.stringify({[k]:{dtype:"F16",shape:[1],data_offsets:[0,2]},__metadata__:{}}));const l=Buffer.alloc(8);l.writeBigUInt64LE(BigInt(h.length));return Buffer.concat([l,h,Buffer.alloc(2)]);};
fs.writeFileSync("home/models/checkpoints/ponyDiffusionV6XL.safetensors",mk("conditioner.embedders.1.model.x"));
fs.writeFileSync("home/models/checkpoints/dreamshaper_8.safetensors",mk("cond_stage_model.transformer.text_model.x"));'
python3 -c "import json; c=json.load(open('$M/helper-home/config.json')); c.pop('comfyVault',None); c.pop('loraCreate',None); c['workspaceRoots']=['$H/home/ws']; c['loras']={'dir':'$H/home/models/loras'}; c['sillytavern']={'autostart':False}; c['comfyuiUrl']='http://127.0.0.1:9889'; c['allowedOrigins']=list(set(c.get('allowedOrigins',[])+['http://localhost:9896'])); json.dump(c,open('home/config.json','w'))"
(cd $R && setsid nohup python3 -m http.server 9896 --bind 127.0.0.1 > $H/site.log 2>&1 &)
PORT=9892 setsid nohup node $R/tests/e2e/bugpass-harness/fakelm.cjs > fakelm.log 2>&1 & echo $! > fakelm.pid
setsid nohup node $R/agent-server/test/mock-comfy.mjs 9889 $H/comfy > comfy.log 2>&1 &
MOCK_REAL_JPEG=1 MOCK_IMG_DELAY=${MOCK_IMG_DELAY:-120} setsid nohup node $R/agent-server/test/mock-booru.mjs 9890 > booru.log 2>&1 &
LMW_E621_BASE=http://127.0.0.1:9890 LMW_RULE34_BASE=http://127.0.0.1:9890 LMW_BOORU_TEST_HOSTS=127.0.0.1:9890 LMW_BOORU_GAP_MS=0 LMW_BANNED_TAGS_URL= \
LMW_LORA_TRAINER_DIR=$H/home/sd-scripts LMW_LORA_TRAINER_PYTHON=$R/agent-server/test/fake-trainer.mjs FAKE_TRAINER_MS=${FAKE_TRAINER_MS:-6000} FAKE_TRAINER_LOG=$H/trainer.json \
setsid nohup node $R/agent-server/server.js --port 9891 --config $H/home/config.json --lmstudio-url http://127.0.0.1:9892 --comfyui-url http://127.0.0.1:9889 --origin http://localhost:9896 --no-sillytavern > helper.log 2>&1 &
sleep 3; ss -ltn | grep -E ":(9896|9892|9889|9890|9891)\b"
