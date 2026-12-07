import { describe, it, expect } from "vitest";
import {
  ANIMATED_STYLE,
  buildCharacterPrompt,
  buildShotClipPrompt,
  buildShotFramePrompt,
  normalizeAnimatedPlan,
  shotCharacters,
  shotRange,
  shotSeconds,
  type AnimatedPlan,
} from "../lib/video/animated";
import { buildShotArgs, clipSeconds, offsetWords } from "../lib/video/render";

const plan: AnimatedPlan = {
  title: "La Fatiga",
  voice: "femenina",
  characters: [
    { name: "La Fatiga", role: "villano", look: "A chubby gray creature with glowing orange eyes and a bony spine crest." },
    { name: "Sofi", role: "protagonista", look: "A young adult woman in a pink gym set with a high ponytail." },
  ],
  shots: [
    {
      narration: "¿Sientes que algo te jala para abajo?",
      image: "La Fatiga sits on Sofi's back at the gym.",
      action: "Sofi struggles to lift the dumbbell.",
      camera: "low-angle wide shot, slow push-in",
      characters: ["La Fatiga", "Sofi"],
      productVisible: false,
      seconds: 3,
    },
    {
      narration: "",
      image: "The Peach Perfect tub on a bench, morning light.",
      action: "Light sweeps across the label.",
      camera: "extreme close-up, static",
      characters: [],
      productVisible: true,
      seconds: 2,
    },
  ],
};

describe("shotRange", () => {
  it("asks for shots of roughly 2.5 to 4.5 seconds", () => {
    expect(shotRange(30)).toEqual({ min: 7, max: 12 });
    expect(shotRange(15)).toEqual({ min: 4, max: 6 });
    expect(shotRange(60)).toEqual({ min: 13, max: 24 });
  });
});

describe("normalizeAnimatedPlan", () => {
  it("drops unknown characters, clamps seconds and removes the tub without a product", () => {
    const raw: AnimatedPlan = {
      ...plan,
      shots: [{ ...plan.shots[0], characters: ["Sofi", "Nadie"], seconds: 9, productVisible: true }],
    };
    const result = normalizeAnimatedPlan(raw, "ninguno");
    expect(result.shots[0].characters).toEqual(["Sofi"]);
    expect(result.shots[0].seconds).toBe(6);
    expect(result.shots[0].productVisible).toBe(false);
  });
});

describe("prompts", () => {
  it("describes the style without naming any studio", () => {
    for (const text of [ANIMATED_STYLE, buildCharacterPrompt(plan.characters[0]), buildShotClipPrompt(plan.shots[0], 3)]) {
      expect(text).not.toMatch(/pixar|disney|dreamworks/i);
    }
    expect(buildCharacterPrompt(plan.characters[0])).toContain("glowing orange eyes");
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

  it("keeps the tub out of shots that do not show it", () => {
    const prompt = buildShotFramePrompt(plan, plan.shots[0], { characters: 2, product: false });
    expect(prompt).toContain("No supplement tub");
  });

  it("asks Grok for ambient sound only and no text", () => {
    const prompt = buildShotClipPrompt(plan.shots[1], 4);
    expect(prompt).toContain("exactly 4 seconds");
    expect(prompt).toContain("No voices, no speech");
    expect(prompt).toContain("ABSOLUTELY NO TEXT");
    expect(prompt).toContain("never gets a face");
  });

  it("finds the cast of a shot once each", () => {
    const shot = { ...plan.shots[0], characters: ["Sofi", "sofi", "La Fatiga"] };
    expect(shotCharacters(plan, shot).map((row) => row.index)).toEqual([1, 0]);
  });
});

describe("shotSeconds", () => {
  it("stretches a shot to fit its narration, in whole seconds", () => {
    expect(shotSeconds(3, null)).toBe(3);
    expect(shotSeconds(3, 2.1)).toBe(3);
    expect(shotSeconds(3, 3.4)).toBe(4);
    expect(shotSeconds(2, 30)).toBe(10);
  });
});

describe("buildShotArgs", () => {
  it("punches in halfway through longer shots and mixes the narration over the ambient sound", () => {
    const args = buildShotArgs({ video: "clip.mp4", narration: "voz.mp3", seconds: 5, ambient: true, output: "toma.mp4" });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).toContain("trim=duration=2.5");
    expect(graph).toContain("trim=start=2.5");
    expect(graph).toContain("scale=864:1536,crop=720:1280");
    expect(graph).toContain("volume=0.3");
    expect(graph).toContain("amix=inputs=2");
    expect(args).toContain("voz.mp3");
  });

  it("keeps short shots in one framing and uses silence without narration or ambient sound", () => {
    const args = buildShotArgs({ video: "clip.mp4", narration: null, seconds: 3, ambient: false, output: "toma.mp4" });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).not.toContain("split");
    expect(graph).not.toContain("amix");
    expect(args).toContain("anullsrc=r=48000:cl=stereo");
  });
});

describe("render helpers", () => {
  it("counts the shots of an animated plan", () => {
    expect(clipSeconds({ script: null, directPlan: plan })).toEqual([3, 2]);
  });

  it("moves word timings to where each shot starts", () => {
    const words = offsetWords([
      { words: [{ word: "Hola", start: 0.1, end: 0.4 }], start: 0 },
      { words: [{ word: "Sofi", start: 0.2, end: 0.6 }], start: 3 },
    ]);
    expect(words).toEqual([
      { word: "Hola", start: 0.1, end: 0.4 },
      { word: "Sofi", start: 3.2, end: 3.6 },
    ]);
  });
});
