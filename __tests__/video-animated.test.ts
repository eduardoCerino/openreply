import { describe, it, expect } from "vitest";
import {
  ANIMATED_STYLE,
  NARRATOR,
  buildCharacterPrompt,
  buildShotClipPrompt,
  buildShotFramePrompt,
  normalizeAnimatedPlan,
  shotCharacters,
  shotSeconds,
  type AnimatedPlan,
} from "../lib/video/animated";
import { buildShotArgs, clipSeconds } from "../lib/video/render";

const plan: AnimatedPlan = {
  title: "La Fatiga",
  narratorVoice: "Warm adult female storyteller, Mexican accent.",
  characters: [
    {
      name: "La Fatiga",
      role: "villano",
      look: "A chubby gray creature with glowing orange eyes and a bony spine crest.",
      voice: "Raspy, low, mocking male creature voice, Mexican accent.",
    },
    {
      name: "Sofi",
      role: "protagonista",
      look: "A young adult woman in a pink gym set with a high ponytail.",
      voice: "Bright, warm young woman, Mexican accent.",
    },
  ],
  shots: [
    {
      lines: [
        { speaker: NARRATOR, text: "¿Sientes que algo te jala para abajo?", delivery: "curious and intimate, medium pace" },
        { speaker: "La Fatiga", text: "Hoy tampoco terminas, mi reina.", delivery: "smug and teasing; narrowed eyes, sly grin" },
      ],
      image: "La Fatiga sits on Sofi's back at the gym.",
      action: "Sofi struggles to lift the dumbbell.",
      camera: "low-angle wide shot, slow push-in",
      characters: ["La Fatiga", "Sofi"],
      productVisible: false,
      seconds: 5,
    },
    {
      lines: [],
      image: "The Peach Perfect tub on a bench, morning light.",
      action: "Light sweeps across the label.",
      camera: "extreme close-up, static",
      characters: [],
      productVisible: true,
      seconds: 2,
    },
  ],
};

describe("normalizeAnimatedPlan", () => {
  it("drops unknown characters, sends unknown speakers to the narrator and puts speakers on screen", () => {
    const raw: AnimatedPlan = {
      ...plan,
      shots: [
        {
          ...plan.shots[0],
          characters: ["Nadie"],
          lines: [
            { speaker: "sofi", text: "¡Ya basta!", delivery: "angry" },
            { speaker: "Alguien", text: "Hola", delivery: "calm" },
          ],
          seconds: 1,
          productVisible: true,
        },
      ],
    };
    const shot = normalizeAnimatedPlan(raw, "ninguno").shots[0];
    expect(shot.characters).toEqual(["Sofi"]);
    expect(shot.lines.map((line) => line.speaker)).toEqual(["Sofi", NARRATOR]);
    expect(shot.productVisible).toBe(false);
    expect(shot.seconds).toBeGreaterThanOrEqual(2);
  });
});

describe("shotSeconds", () => {
  it("gives a shot enough time to say its lines, within 3-15 s", () => {
    expect(shotSeconds({ lines: [], seconds: 2 })).toBe(3);
    // 12 words at 2.5 words/s + 1 s beat → 6 s.
    expect(shotSeconds({ lines: plan.shots[0].lines, seconds: 3 })).toBe(6);
    const long = { speaker: NARRATOR, text: "palabra ".repeat(60), delivery: "" };
    expect(shotSeconds({ lines: [long], seconds: 3 })).toBe(15);
  });
});

describe("prompts", () => {
  it("describes the style without naming any studio", () => {
    for (const text of [ANIMATED_STYLE, buildCharacterPrompt(plan.characters[0]), buildShotClipPrompt(plan, plan.shots[0], 6)]) {
      expect(text).not.toMatch(/pixar|disney|dreamworks/i);
    }
    expect(buildCharacterPrompt(plan.characters[0])).toContain("glowing orange eyes");
  });

  it("has Grok speak each line with the speaker's voice, delivery and lip sync", () => {
    const prompt = buildShotClipPrompt(plan, plan.shots[0], 6);
    expect(prompt).toContain("Mexican Spanish");
    expect(prompt).toContain("An off-screen narrator (voice: Warm adult female storyteller");
    expect(prompt).toContain("Nobody on screen moves their lips while the narrator speaks");
    expect(prompt).toContain("La Fatiga (voice: Raspy, low, mocking");
    expect(prompt).toContain("smug and teasing; narrowed eyes, sly grin");
    expect(prompt).toContain('"Hoy tampoco terminas, mi reina."');
    expect(prompt).toContain("lips move in sync");
    expect(prompt).toContain("No music");
    expect(prompt).toContain("short natural pauses between lines");
    expect(prompt).toContain("ABSOLUTELY NO TEXT");
  });

  it("keeps silent shots silent and the tub from talking", () => {
    const prompt = buildShotClipPrompt(plan, plan.shots[1], 2);
    expect(prompt).toContain("Nobody speaks in this shot");
    expect(prompt).toContain("never talks");
  });

  it("says the brand the way it is pronounced", () => {
    const shot = { ...plan.shots[0], lines: [{ speaker: NARRATOR, text: "Prueba Peach Perfect.", delivery: "happy" }] };
    expect(buildShotClipPrompt(plan, shot, 3)).not.toContain("Peach Perfect");
  });

  it("numbers the character designs first and the tub after them", () => {
    const shot = { ...plan.shots[0], productVisible: true };
    const prompt = buildShotFramePrompt(plan, shot, { characters: 2, product: true }, "creatina");
    expect(prompt).toContain("Image 1 = design of La Fatiga");
    expect(prompt).toContain("Image 2 = design of Sofi");
    expect(prompt).toContain("Image 3 = PRODUCT reference");
    expect(prompt).toContain("booty builder™");
    expect(prompt).toContain("not a character");
  });

  it("starts the shot on the first speaker's expression", () => {
    const shot = { ...plan.shots[0], lines: [plan.shots[0].lines[1]] };
    const prompt = buildShotFramePrompt(plan, shot, { characters: 2, product: false });
    expect(prompt).toContain("La Fatiga's expression and pose already show: smug and teasing");
    expect(prompt).toContain("No supplement tub");
  });

  it("finds the cast of a shot once each", () => {
    const shot = { ...plan.shots[0], characters: ["Sofi", "sofi", "La Fatiga"] };
    expect(shotCharacters(plan, shot).map((row) => row.index)).toEqual([1, 0]);
  });
});

describe("buildShotArgs", () => {
  it("punches in halfway through longer shots and keeps the clip's own sound", () => {
    const args = buildShotArgs({ video: "clip.mp4", seconds: 5, audio: true, output: "toma.mp4" });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).toContain("trim=duration=2.5");
    expect(graph).toContain("trim=start=2.5");
    expect(graph).toContain("scale=864:1536,crop=720:1280");
    expect(graph).toContain("[0:a]");
    expect(graph).not.toContain("volume");
    expect(args).not.toContain("anullsrc=r=48000:cl=stereo");
  });

  it("keeps short shots in one framing and uses silence when the clip has no sound", () => {
    const args = buildShotArgs({ video: "clip.mp4", seconds: 3, audio: false, output: "toma.mp4" });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).not.toContain("split");
    expect(graph).toContain("[1:a]");
    expect(args).toContain("anullsrc=r=48000:cl=stereo");
  });
});

describe("render helpers", () => {
  it("counts the shots of an animated plan", () => {
    expect(clipSeconds({ script: null, directPlan: plan })).toEqual([5, 2]);
  });
});
