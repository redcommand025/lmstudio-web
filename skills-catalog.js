/* LM Studio Web — built-in agent skills.
 * To add a built-in skill: drop a markdown file in skills/ and add an entry here
 * (id, name, description, file, and optional auto-detect hints). Custom skills
 * can also be pasted in Agent settings → Skills (saved in the user's account).
 * alsoEnable: other skill ids to include whenever this skill is on (unless the
 * user turned those others Off). */
window.SKILLS_CATALOG = [
  {
    id: "twine-sugarcube-tweego",
    name: "Twine / SugarCube 2 / Tweego",
    description: "Writing, debugging, and compiling Twine stories in the SugarCube 2 format with Tweego.",
    file: "skills/twine-sugarcube-tweego.md",
    auto: {
      keywords: ["twine", "sugarcube", "tweego", "twee", "storyformat", "story format", "storydata", "story data", "storytitle", "story title"],
      extensions: [".twee", ".tw"],
      contains: ["StoryData", "StoryTitle"],
    },
  },
  {
    id: "degrees-of-lewdity",
    name: "Degrees of Lewdity (coding)",
    description: "DoL and fork conventions: folder layout, compile scripts, widgets, variables, and save compatibility. Use with the Twine skill.",
    file: "skills/degrees-of-lewdity.md",
    alsoEnable: ["twine-sugarcube-tweego"],
    auto: {
      keywords: ["degrees of lewdity", "degree of lewdity", "vrelnir", "dol plus", "dol+"],
      wordKeywords: ["dol"],
      files: ["DoL Changelog.txt", "variables-versionUpdate.twee", "sugarcubeConfig.js"],
      fileAny: ["compile.sh", "compile.bat"],
      dirAny: ["game"],
      contains: ["variablesVersionUpdate", "StartConfig"],
    },
  },
];
