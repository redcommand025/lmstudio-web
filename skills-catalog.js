/* LM Studio Web — built-in agent skills.
 * To add a built-in skill: drop a markdown file in skills/ and add an entry here
 * (id, name, description, file, and optional auto-detect hints). Custom skills
 * can also be pasted in Agent settings → Skills (saved in the user's account). */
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
];
