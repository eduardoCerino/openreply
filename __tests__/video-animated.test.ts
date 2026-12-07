import { describe, it, expect } from "vitest";
import {
  ANIMATED_STYLE,
  buildCharacterPrompt,
  buildShotClipPrompt,
  buildShotFramePrompt,
  normalizeAnimatedPlan,
  shotCharacters,
  shotRange,
  buildNarrationTimeline,
  clipDuration,
  type AnimatedPlan,
} from "../lib/video/animated";
import { buildNarrationMixArgs, buildShotArgs, clipSeconds } from "../lib/video/render";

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

const word = (text: string, start: number) => ({ word: text, start, end: start + 0.3 });

describe("buildNarrationTimeline", () => {
  const shots = [
    { narration: "Uno dos tres", seconds: 3 },
    { narration: "", seconds: 2 },
    { narration: "cuatro cinco", seconds: 3 },
    { narration: "seis", seconds: 2 },
  ];
  const words = [word("Uno", 0.1), word("dos", 0.5), word("tres", 0.9), word("cuatro", 2.0), word("cinco", 2.4), word("seis", 3.5)];

  it("cuts each narrated shot where its first word is spoken, so the voice never stops", () => {
    const seconds = buildNarrationTimeline(shots, words, 3.9);
    // Shot 1 + the silent shot 2 share 0 → 2.0, shot 3 runs 2.0 → 3.5, shot 4 runs 3.5 → 3.9 + tail.
    expect(seconds).toEqual([1.2, 0.8, 1.5, 1.2]);
    expect(seconds.reduce((sum, value) => sum + value, 0)).toBeCloseTo(4.7);
  });

  it("gives leading silent shots part of the first narrated shot", () => {
    const seconds = buildNarrationTimeline([{ narration: "", seconds: 2 }, ...shots.slice(0, 1)], words.slice(0, 3), 1.2);
    expect(seconds).toEqual([0.8, 1.2]);
  });

  it("scales the planned lengths when there is no narration", () => {
    expect(buildNarrationTimeline([{ narration: "", seconds: 2 }, { narration: "", seconds: 2 }], [], 3.2)).toEqual([2, 2]);
  });

  it("never puts two cuts on top of each other", () => {
    const seconds = buildNarrationTimeline(
      [{ narration: "a", seconds: 2 }, { narration: "b", seconds: 2 }],
      [word("a", 0), word("b", 0.1)],
      2
    );
    expect(seconds[0]).toBeGreaterThanOrEqual(0.8);
  });
});

describe("clipDuration", () => {
  it("renders whole seconds that cover the shot, within Grok's 2-15 s", () => {
    expect(clipDuration(1.2)).toBe(2);
    expect(clipDuration(3.4)).toBe(4);
    expect(clipDuration(22)).toBe(15);
  });
});

describe("buildShotArgs", () => {
  it("punches in halfway through longer shots and keeps the ambient sound low", () => {
    const args = buildShotArgs({ video: "clip.mp4", seconds: 5, ambient: true, output: "toma.mp4" });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).toContain("trim=duration=2.5");
    expect(graph).toContain("trim=start=2.5");
    expect(graph).toContain("scale=864:1536,crop=720:1280");
    expect(graph).toContain("volume=0.3");
    expect(args).not.toContain("anullsrc=r=48000:cl=stereo");
  });

  it("keeps short shots in one framing and uses silence when the clip has no sound", () => {
    const args = buildShotArgs({ video: "clip.mp4", seconds: 1.6, ambient: false, output: "toma.mp4" });
    const graph = args[args.indexOf("-filter_complex") + 1];
    expect(graph).not.toContain("split");
    expect(graph).toContain("[1:a]");
    expect(args).toContain("anullsrc=r=48000:cl=stereo");
    expect(args).toContain("1.6");
  });
});

describe("buildNarrationMixArgs", () => {
  it("mixes the narration over the joined shots without re-encoding the video", () => {
    const args = buildNarrationMixArgs("tomas.mp4", "narracion.mp3", "final.mp4");
    expect(args[args.indexOf("-filter_complex") + 1]).toContain("amix=inputs=2:duration=first");
    expect(args).toContain("copy");
  });
});

describe("render helpers", () => {
  it("counts the shots of an animated plan", () => {
    expect(clipSeconds({ script: null, directPlan: plan })).toEqual([3, 2]);
  });
});
