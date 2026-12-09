// Google button while the provider is disabled: the message shows on the site (no bare JSON page). node tests/e2e/google-signin.cjs [site url]
const puppeteer = require(process.env.PUPPETEER || "puppeteer-core");
(async () => {
  const br = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  const p = await br.newPage();
  await p.goto(process.argv[2] || "https://redcommand025.github.io/lmstudio-web/", { waitUntil: "networkidle2" });
  await p.click("#google-signin"); await new Promise((r) => setTimeout(r, 4000));
  console.log(p.url().slice(0, 120)); console.log((await p.evaluate(() => document.body.innerText)).slice(0, 300));
  await br.close();
})();
