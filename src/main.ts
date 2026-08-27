import type {
  DeckId,
  DeckState,
  JogState,
  LevelFrame,
  PhaseFrame,
  SampleId,
  Tint,
  WaveFrame,
} from "./types";
import { Engine, CURVE_LABELS, type CrossfaderCurve } from "./audio/engine";
import { FX } from "./audio/fx";
import { loadDemo, loadFile, type LoadedTrack } from "./audio/library";
import { demoTracks, renderSamplerKit } from "./audio/synth";
import { Fader, JogWheel, Knob, Pad, Segmented } from "./ui/widgets";
import { OverviewWave, PhaseMeter, ScrollWave, VuMeter } from "./ui/render";
import {
  el,
  formatBpm,
  formatClock,
  formatSigned,
  formatTime,
  setAttr,
  setText,
  toast,
} from "./ui/dom";

const DECKS: readonly DeckId[] = ["a", "b"];
const CUE_TINTS: readonly Tint[] = ["hazard", "cyan", "yellow", "green"];
const LOOP_BEATS = [1, 2, 4, 8] as const;
const SAMPLE_ORDER: readonly SampleId[] = [
  "kick",
  "snare",
  "clap",
  "hat",
  "cowbell",
  "airhorn",
  "vox",
  "riser",
];
const EQ_BANDS = [
  { key: "high", mount: "hi", label: "HIGH" },
  { key: "mid", mount: "mid", label: "MID" },
  { key: "low", mount: "low", label: "LOW" },
] as const;

const ZOOM_OPTIONS = [
  { value: "4", label: "4s" },
  { value: "8", label: "8s" },
  { value: "16", label: "16s" },
  { value: "32", label: "32s" },
] as const;

const AUTOMIX_BEATS = 16;
/** Length of the tempo ride when SYNC is released, in beats. */
const TEMPO_RIDE_BEATS = 16;
const REMAIN_WARN = 30;
const COACH_KEY = "kombine.coach.v1";

const COACH_STEPS = [
  "Deck A is loaded. Tap the big PLAY button to start the music.",
  "Tap SYNC on deck B. That matches B's tempo and beats to deck A.",
  "Start B playing, then drag the long CROSSFADER from A across to B.",
  "Pull deck A's LOW knob down before you bring B in. Swapping the bass is the whole trick.",
  "In a hurry? SMOOTH MIX syncs, swaps the bass and rides the fader for you.",
];

const HELP_STEPS = [
  "Load a track on each deck: tap LOAD, or drag audio files anywhere onto the mixer.",
  "Press PLAY on deck A. The waveform scrolls under the playhead; the coloured bands show bass, mids and highs.",
  "Press SYNC on deck B to lock it to deck A's tempo, then press PLAY on B. Watch BEAT PHASE at the top: when it reads LOCKED, the beats line up.",
  "Slide the CROSSFADER from A toward B to bring deck B in.",
  "Before you bring a track in, kill its LOW knob, then open it back up as you cross over. Two basslines fight; one wins.",
  "Set HOT CUES to mark a drop, tap AUTO LOOP to hold a section, and use FX for a lift into the next track.",
  "Tap SMOOTH MIX to watch the whole transition performed for you, then try it by hand.",
];

const HELP_KEYS: ReadonlyArray<[string, string]> = [
  ["Q / P", "play or pause deck A / B"],
  ["A / L", "cue deck A / B"],
  ["S / K", "sync deck A / B"],
  ["Z X C V", "hot cues on deck A"],
  [", . / \\", "hot cues on deck B"],
  ["← →", "nudge the crossfader"],
  ["1 – 8", "sampler pads"],
  ["SPACE", "smooth mix"],
  ["R", "record"],
  ["?", "this panel"],
];

interface DeckUi {
  id: DeckId;
  other: DeckId;
  jog: JogWheel;
  wave: ScrollWave;
  overview: OverviewWave;
  vu: VuMeter;
  pitch: Fader;
  eq: Record<"low" | "mid" | "high", Knob>;
  filter: Knob;
  cuePads: Pad[];
  loopPads: Pad[];
  loopCtl: Record<"back" | "forward" | "halve" | "double" | "exit", Pad>;
  fxPads: Pad[];
  fxAmount: Knob;
  fxWet: Knob;
  fxHint: HTMLElement;
  waveBox: HTMLElement;
  title: HTMLElement;
  sub: HTMLElement;
  bpmOut: HTMLElement;
  pitchOut: HTMLElement;
  posOut: HTMLElement;
  remainOut: HTMLElement;
  remainWrap: HTMLElement;
  playBtn: HTMLButtonElement;
  syncBtn: HTMLButtonElement;
  monitorBtn: HTMLButtonElement;
  state: DeckState;
  level: LevelFrame;
  frame: WaveFrame;
  phase: PhaseFrame;
  angle: number;
  jogState: JogState;
  loading: boolean;
}

interface AutomixRun {
  from: DeckId;
  to: DeckId;
  startedAt: number;
  durationMs: number;
}

function blankDeckState(id: DeckId): DeckState {
  return {
    id,
    track: null,
    position: 0,
    playing: false,
    rate: 0,
    pitch: 0,
    bpm: 0,
    beatPhase: 0,
    beat: 0,
    loop: { enabled: false, start: 0, end: 0, beats: null },
    cues: [null, null, null, null],
    cuePoint: 0,
    synced: false,
    scratching: false,
    level: { peak: 0, rms: 0 },
  };
}

class App {
  private readonly engine: Engine;
  private readonly ui: Record<DeckId, DeckUi>;
  private readonly crossfader: Fader;
  private readonly masterVu: VuMeter;
  private readonly phaseMeter: PhaseMeter;
  private readonly samplePads: Partial<Record<SampleId, Pad>> = {};
  private readonly masterLevelFrame: LevelFrame = { peak: 0, rms: 0, clip: false };
  private readonly masterBpmOut = el("master-bpm");
  private readonly recTime = el("rec-time");
  private readonly recBtn = el<HTMLButtonElement>("btn-record");
  private readonly recDownload = el<HTMLAnchorElement>("rec-download");
  private readonly automixHint = el("automix-hint");
  private readonly automixBtn = el<HTMLButtonElement>("btn-automix");
  private readonly fileInput = el<HTMLInputElement>("file-input");
  private readonly dropzone = el("dropzone");
  private readonly appRoot = el("app");
  private readonly coachHost = el("coach");
  private readonly coachText = el("coach-text");
  private readonly helpPanel = el("help");

  private tempoMaster: DeckId = "a";
  private secondsPerScreen = 8;
  private automix: AutomixRun | null = null;
  private fileTarget: DeckId = "a";
  private lastFrameTime = performance.now();
  private coachStep = 0;
  private dragDepth = 0;
  private objectUrl: string | null = null;

  constructor(engine: Engine) {
    this.engine = engine;

    this.crossfader = new Fader({
      mount: el("crossfader"),
      label: "CROSSFADER",
      orient: "h",
      value: 0,
      min: -1,
      max: 1,
      defaultValue: 0,
      centred: true,
      tint: "bone",
      format: (v) => (v < -0.02 ? "A" : v > 0.02 ? "B" : "A · B"),
      onChange: (v) => this.onCrossfaderMoved(v),
    });

    new Knob({
      mount: el("master-vol"),
      label: "LEVEL",
      value: 0.85,
      defaultValue: 0.85,
      tint: "bone",
      size: "md",
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => this.engine.setMasterLevel(v),
    });

    new Knob({
      mount: el("sampler-vol"),
      label: "LEVEL",
      value: 0.7,
      defaultValue: 0.7,
      tint: "magenta",
      size: "sm",
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => this.engine.setSamplerLevel(v),
    });

    this.masterVu = new VuMeter(el<HTMLCanvasElement>("vu-master"), { orient: "v" });
    this.phaseMeter = new PhaseMeter(el<HTMLCanvasElement>("phase-canvas"));

    this.ui = { a: this.buildDeck("a"), b: this.buildDeck("b") };

    this.buildGlobalControls();
    this.buildSampler();
    this.buildHelp();
    this.bindTransport();
    this.bindWaveInteraction();
    this.bindFiles();
    this.bindKeyboard();

    this.engine.setMasterLevel(0.85);
    this.engine.setSamplerLevel(0.7);
    window.addEventListener("resize", () => this.resize(), { passive: true });
    window.addEventListener("orientationchange", () => this.resize(), { passive: true });
  }

  /* ═══════════════════════════ construction ═══════════════════════════ */

  private buildDeck(id: DeckId): DeckUi {
    const deck = this.engine.decks[id];
    const other: DeckId = id === "a" ? "b" : "a";
    const tint: Tint = id === "a" ? "hazard" : "cyan";
    const waveBox = document.querySelector<HTMLElement>(`.wave--${id}`);
    if (!waveBox) throw new Error(`Missing .wave--${id} in index.html`);

    const jogState: JogState = {
      loaded: false,
      playing: false,
      angle: 0,
      position: 0,
      duration: 0,
      bend: 0,
      scratching: false,
    };

    const jog = new JogWheel({
      mount: el(`jog-${id}`),
      deck: id,
      onGrab: () => deck.grabPlatter(),
      onDrag: (_delta, velocity) => deck.movePlatter(velocity),
      onRelease: () => deck.releasePlatter(),
      onBend: (amount) => deck.setBend(amount),
    });

    const cueHost = el(`cues-${id}`);
    const cuePads = CUE_TINTS.map(
      (cueTint, index) =>
        new Pad({
          mount: cueHost,
          label: String(index + 1),
          sub: "SET",
          tint: cueTint,
          state: "empty",
          onDown: () => {
            deck.hitCue(index);
            this.advanceCoachOn(0);
          },
          onHold: () => {
            deck.clearCue(index);
            toast(`Deck ${id.toUpperCase()} cue ${index + 1} cleared`, cueTint);
          },
        }),
    );

    const loopHost = el(`loops-${id}`);
    const loopPads = LOOP_BEATS.map(
      (beats) =>
        new Pad({
          mount: loopHost,
          label: String(beats),
          sub: beats === 1 ? "BEAT" : "BEATS",
          tint: "yellow",
          onDown: () => {
            const loop = deck.loop;
            if (loop.enabled && loop.beats === beats) deck.exitLoop();
            else deck.setLoopBeats(beats);
          },
        }),
    );

    const loopCtlHost = el(`loopctl-${id}`);
    const makeCtl = (label: string, sub: string, ctlTint: Tint, action: () => void): Pad =>
      new Pad({ mount: loopCtlHost, label, sub, tint: ctlTint, onDown: action });
    const loopCtl = {
      back: makeCtl("◄", "JUMP 4", "bone", () => deck.jumpBeats(-4)),
      forward: makeCtl("►", "JUMP 4", "bone", () => deck.jumpBeats(4)),
      halve: makeCtl("½", "LOOP", "yellow", () => deck.halveLoop()),
      double: makeCtl("×2", "LOOP", "yellow", () => deck.doubleLoop()),
      exit: makeCtl("EXIT", "LOOP", "red", () => deck.exitLoop()),
    };

    const fxHost = el(`fx-${id}`);
    const fxPads = FX.map(
      (fx) =>
        new Pad({
          mount: fxHost,
          label: fx.label,
          tint: fx.tint,
          onDown: () => {
            const next = deck.fx.selected === fx.id ? null : fx.id;
            deck.fx.select(next);
            if (next && this.ui[id].fxWet.value < 0.05) {
              this.ui[id].fxWet.setValue(0.45);
              deck.fx.setMix(0.45);
            }
          },
        }),
    );

    const eqKnobs = {} as Record<"low" | "mid" | "high", Knob>;
    for (const band of EQ_BANDS) {
      eqKnobs[band.key] = new Knob({
        mount: el(`${band.mount}-${id}`),
        label: band.label,
        value: 0,
        min: -26,
        max: 6,
        defaultValue: 0,
        bipolar: true,
        tint,
        size: "md",
        format: (v) => (v <= -25 ? "KILL" : `${formatSigned(v)}dB`),
        onChange: (v) => deck.setEq(band.key, v),
      });
    }

    new Fader({
      mount: el(`vol-${id}`),
      label: "VOLUME",
      orient: "v",
      value: 0.8,
      defaultValue: 0.8,
      tint,
      format: (v) => `${Math.round(v * 100)}%`,
      onChange: (v) => deck.setVolume(v),
    });

    new Knob({
      mount: el(`trim-${id}`),
      label: "GAIN",
      value: 0,
      min: -12,
      max: 12,
      defaultValue: 0,
      bipolar: true,
      tint: "bone",
      size: "sm",
      format: (v) => `${formatSigned(v)}dB`,
      onChange: (v) => deck.setTrimDb(v),
    });

    return {
      id,
      other,
      jog,
      jogState,
      wave: new ScrollWave(el<HTMLCanvasElement>(`wave-${id}`), id),
      overview: new OverviewWave(el<HTMLCanvasElement>(`ov-${id}`), id),
      vu: new VuMeter(el<HTMLCanvasElement>(`vu-${id}`), { orient: "v", tint }),
      pitch: new Fader({
        mount: el(`pitch-${id}`),
        label: "PITCH",
        orient: "v",
        value: 0,
        min: -8,
        max: 8,
        defaultValue: 0,
        step: 0.05,
        centred: true,
        tint,
        format: (v) => `${formatSigned(v)}%`,
        onChange: (v) => deck.setPitch(v),
      }),
      eq: eqKnobs,
      filter: new Knob({
        mount: el(`filter-${id}`),
        label: "FILTER",
        value: 0,
        min: -1,
        max: 1,
        defaultValue: 0,
        bipolar: true,
        tint: "magenta",
        size: "lg",
        format: (v) =>
          v < -0.03 ? `LP ${Math.round(-v * 100)}` : v > 0.03 ? `HP ${Math.round(v * 100)}` : "OFF",
        onChange: (v) => deck.setFilter(v),
      }),
      cuePads,
      loopPads,
      loopCtl,
      fxPads,
      fxAmount: new Knob({
        mount: el(`fx-amt-${id}`),
        label: "AMOUNT",
        value: 0.4,
        defaultValue: 0.4,
        tint,
        size: "md",
        format: (v) => `${Math.round(v * 100)}%`,
        onChange: (v) => deck.fx.setAmount(v),
      }),
      fxWet: new Knob({
        mount: el(`fx-wet-${id}`),
        label: "WET",
        value: 0,
        defaultValue: 0,
        tint,
        size: "md",
        format: (v) => `${Math.round(v * 100)}%`,
        onChange: (v) => deck.fx.setMix(v),
      }),
      fxHint: el(`fx-hint-${id}`),
      waveBox,
      title: el(`title-${id}`),
      sub: el(`sub-${id}`),
      bpmOut: el(`bpm-${id}`),
      pitchOut: el(`pitch-read-${id}`),
      posOut: el(`pos-${id}`),
      remainOut: el(`rem-${id}`),
      remainWrap: el(`rem-wrap-${id}`),
      playBtn: el<HTMLButtonElement>(`btn-play-${id}`),
      syncBtn: el<HTMLButtonElement>(`btn-sync-${id}`),
      monitorBtn: el<HTMLButtonElement>(`btn-monitor-${id}`),
      state: blankDeckState(id),
      level: { peak: 0, rms: 0, clip: false },
      frame: {
        deck: id,
        peaks: null,
        position: 0,
        duration: 0,
        bpm: 120,
        beatOffset: 0,
        secondsPerScreen: this.secondsPerScreen,
        loop: { enabled: false, start: 0, end: 0, beats: null },
        cues: [null, null, null, null],
        playing: false,
        master: id === "a",
      },
      phase: { bpm: 0, phase: 0, playing: false, drift: null },
      angle: 0,
      loading: false,
    };
  }

  private buildGlobalControls(): void {
    new Segmented<CrossfaderCurve>({
      mount: el("cf-curve"),
      label: "CURVE",
      options: [
        { value: "smooth", label: CURVE_LABELS.smooth },
        { value: "linear", label: CURVE_LABELS.linear },
        { value: "sharp", label: CURVE_LABELS.sharp },
      ],
      value: "smooth",
      tint: "bone",
      onChange: (value) => this.engine.setCurve(value),
    });

    new Segmented({
      mount: el("wave-zoom"),
      label: "ZOOM",
      options: ZOOM_OPTIONS,
      value: "8",
      tint: "bone",
      onChange: (value) => {
        this.secondsPerScreen = Number(value);
      },
    });

    new Segmented<DeckId>({
      mount: el("master-src"),
      label: "TEMPO",
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
      value: "a",
      tint: "bone",
      onChange: (value) => {
        this.tempoMaster = value;
      },
    });

    new Segmented<DeckId>({
      mount: el("deck-switch"),
      label: "DECK",
      options: [
        { value: "a", label: "A" },
        { value: "b", label: "B" },
      ],
      value: "a",
      tint: "bone",
      onChange: (value) => {
        this.appRoot.dataset.activeDeck = value;
      },
    });
  }

  private buildSampler(): void {
    const host = el("sampler");
    for (const id of SAMPLE_ORDER) {
      const pad = this.engine.pads[id];
      this.samplePads[id] = new Pad({
        mount: host,
        label: pad?.label ?? id.toUpperCase(),
        sub: pad?.gated ? "HOLD" : "ONE SHOT",
        tint: pad?.tint ?? "bone",
        momentary: pad?.gated ?? false,
        state: pad ? "idle" : "disabled",
        onDown: () => this.engine.triggerSample(id),
        onUp: () => this.engine.releaseSample(id),
      });
    }
  }

  private buildHelp(): void {
    const steps = el("help-steps");
    HELP_STEPS.forEach((text, index) => {
      const li = document.createElement("li");
      li.className = "help__step";
      const num = document.createElement("b");
      num.className = "help__step-n";
      num.textContent = String(index + 1);
      const span = document.createElement("span");
      span.textContent = text;
      li.append(num, span);
      steps.append(li);
    });

    const keys = el("help-kbd");
    for (const [key, description] of HELP_KEYS) {
      const dt = document.createElement("dt");
      dt.className = "help__key";
      dt.textContent = key;
      const dd = document.createElement("dd");
      dd.className = "help__def";
      dd.textContent = description;
      keys.append(dt, dd);
    }

    const toggleHelp = (open: boolean) => {
      this.helpPanel.hidden = !open;
      setAttr(el("btn-help"), "aria-pressed", String(open));
    };
    el("btn-help").addEventListener("click", () => toggleHelp(this.helpPanel.hidden));
    el("btn-help-close").addEventListener("click", () => toggleHelp(false));

    this.coachStep = Number(window.localStorage.getItem(COACH_KEY) ?? "0");
    el("btn-coach-next").addEventListener("click", () => this.nextCoach());
    this.renderCoach();
  }

  private bindTransport(): void {
    for (const id of DECKS) {
      const deck = this.engine.decks[id];
      const ui = this.ui[id];

      ui.playBtn.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        deck.toggle();
        this.advanceCoachOn(0);
      });

      const cueBtn = el<HTMLButtonElement>(`btn-cue-${id}`);
      cueBtn.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        cueBtn.setPointerCapture(event.pointerId);
        deck.cueDown();
      });
      cueBtn.addEventListener("pointerup", () => deck.cueUp());
      cueBtn.addEventListener("pointercancel", () => deck.cueUp());

      ui.syncBtn.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        this.toggleSync(id);
      });

      el(`btn-load-${id}`).addEventListener("click", () => {
        this.fileTarget = id;
        this.fileInput.click();
      });

      el(`btn-eject-${id}`).addEventListener("click", () => {
        deck.eject();
        this.refreshDeckChrome(id);
        toast(`Deck ${id.toUpperCase()} ejected`);
      });

      ui.monitorBtn.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        const next = !this.engine.isMonitoring(id);
        this.engine.setMonitor(id, next);
        setAttr(ui.monitorBtn, "aria-pressed", String(next));
      });
    }

    el("btn-panic").addEventListener("click", () => this.resetFx());
    this.automixBtn.addEventListener("click", () => this.toggleAutomix());
    this.recBtn.addEventListener("click", () => void this.toggleRecording());

    const fullscreenBtn = el<HTMLButtonElement>("btn-fullscreen");
    if (typeof document.documentElement.requestFullscreen !== "function") {
      // iPhone Safari has no element fullscreen; a dead button is worse than none.
      fullscreenBtn.classList.add("is-hidden");
    } else {
      fullscreenBtn.addEventListener("click", () => {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void document.documentElement.requestFullscreen();
      });
      // The request is async and can be refused, so the lamp follows the real
      // state rather than what we asked for.
      document.addEventListener("fullscreenchange", () => {
        setAttr(fullscreenBtn, "aria-pressed", String(document.fullscreenElement !== null));
      });
    }
  }

  private bindWaveInteraction(): void {
    for (const id of DECKS) {
      const deck = this.engine.decks[id];
      const ui = this.ui[id];

      const scrub = (canvas: HTMLElement, toTime: (clientX: number) => number) => {
        let active = false;
        canvas.addEventListener("pointerdown", (event) => {
          if (!deck.track) return;
          event.preventDefault();
          active = true;
          canvas.setPointerCapture(event.pointerId);
          deck.seek(toTime(event.clientX));
        });
        canvas.addEventListener("pointermove", (event) => {
          if (active && deck.track) deck.seek(toTime(event.clientX));
        });
        const end = () => {
          active = false;
        };
        canvas.addEventListener("pointerup", end);
        canvas.addEventListener("pointercancel", end);
      };

      const waveCanvas = el<HTMLCanvasElement>(`wave-${id}`);
      scrub(waveCanvas, (clientX) => ui.wave.timeAtClientX(clientX, ui.frame));

      const ovCanvas = el<HTMLCanvasElement>(`ov-${id}`);
      scrub(ovCanvas, (clientX) => ui.overview.ratioAtClientX(clientX) * (deck.track?.duration ?? 0));
    }
  }

  private bindFiles(): void {
    this.fileInput.addEventListener("change", () => {
      const files = this.fileInput.files;
      if (!files || files.length === 0) return;
      void this.loadFiles(Array.from(files), this.fileTarget);
      this.fileInput.value = "";
    });

    window.addEventListener("dragover", (event) => {
      event.preventDefault();
      this.dropzone.dataset.active = "true";
    });
    window.addEventListener("dragenter", (event) => {
      event.preventDefault();
      this.dragDepth++;
    });
    window.addEventListener("dragleave", () => {
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) this.dropzone.dataset.active = "false";
    });
    window.addEventListener("drop", (event) => {
      event.preventDefault();
      this.dragDepth = 0;
      this.dropzone.dataset.active = "false";
      const files = Array.from(event.dataTransfer?.files ?? []).filter((f) =>
        f.type.startsWith("audio/") || /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(f.name),
      );
      if (files.length === 0) return;
      // Drop on the left half feeds deck A, right half deck B.
      const target: DeckId = event.clientX < window.innerWidth / 2 ? "a" : "b";
      void this.loadFiles(files, target);
    });
  }

  private bindKeyboard(): void {
    const cueKeys: Record<string, [DeckId, number]> = {
      z: ["a", 0],
      x: ["a", 1],
      c: ["a", 2],
      v: ["a", 3],
      ",": ["b", 0],
      ".": ["b", 1],
      "/": ["b", 2],
      "\\": ["b", 3],
    };

    window.addEventListener("keydown", (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
      const key = event.key.toLowerCase();

      const cue = cueKeys[key];
      if (cue) {
        event.preventDefault();
        this.engine.decks[cue[0]].hitCue(cue[1]);
        return;
      }

      if (key >= "1" && key <= "8") {
        const sample = SAMPLE_ORDER[Number(key) - 1];
        if (sample) {
          event.preventDefault();
          this.engine.triggerSample(sample);
          this.samplePads[sample]?.flash();
        }
        return;
      }

      switch (key) {
        case "q":
          event.preventDefault();
          this.engine.decks.a.toggle();
          break;
        case "p":
          event.preventDefault();
          this.engine.decks.b.toggle();
          break;
        case "a":
          event.preventDefault();
          this.engine.decks.a.cueDown();
          break;
        case "l":
          event.preventDefault();
          this.engine.decks.b.cueDown();
          break;
        case "s":
          event.preventDefault();
          this.toggleSync("a");
          break;
        case "k":
          event.preventDefault();
          this.toggleSync("b");
          break;
        case "arrowleft":
          event.preventDefault();
          this.nudgeCrossfader(-0.08);
          break;
        case "arrowright":
          event.preventDefault();
          this.nudgeCrossfader(0.08);
          break;
        case " ":
          event.preventDefault();
          this.toggleAutomix();
          break;
        case "r":
          event.preventDefault();
          void this.toggleRecording();
          break;
        case "?":
          event.preventDefault();
          this.helpPanel.hidden = !this.helpPanel.hidden;
          break;
        default:
          break;
      }
    });

    window.addEventListener("keyup", (event) => {
      const key = event.key.toLowerCase();
      if (key === "a") this.engine.decks.a.cueUp();
      if (key === "l") this.engine.decks.b.cueUp();
    });
  }

  /* ═══════════════════════════ actions ═══════════════════════════ */

  private onCrossfaderMoved(value: number): void {
    this.engine.setCrossfader(value);
    if (this.automix) this.cancelAutomix("Smooth mix cancelled, you took the fader");
    this.advanceCoachOn(2);
  }

  private nudgeCrossfader(delta: number): void {
    const next = Math.min(1, Math.max(-1, this.engine.crossfaderValue + delta));
    this.crossfader.setValue(next, true);
    this.engine.setCrossfader(next);
  }

  /**
   * Second tap on a lit SYNC hands the deck its own tempo back, ridden over a
   * phrase instead of snapped, so the change reads as intentional.
   */
  private toggleSync(id: DeckId): void {
    const deck = this.engine.decks[id];
    if (deck.isSynced) {
      const native = deck.track?.analysis.bpm ?? 0;
      const wasPlaying = deck.isPlaying;
      deck.releaseSync(TEMPO_RIDE_BEATS);
      this.ui[id].pitch.setValue(0, true);
      toast(
        wasPlaying
          ? `Deck ${id.toUpperCase()} riding back to ${native.toFixed(1)} BPM over ${TEMPO_RIDE_BEATS} beats`
          : `Deck ${id.toUpperCase()} sync off`,
        id === "a" ? "hazard" : "cyan",
      );
      return;
    }
    const leader: DeckId = id === "a" ? "b" : "a";
    if (!this.engine.decks[leader].track) {
      toast(`Load a track on deck ${leader.toUpperCase()} to sync against`, "red");
      return;
    }
    if (this.engine.sync(id, leader)) {
      this.tempoMaster = leader;
      this.ui[id].pitch.setValue(0, true);
      toast(
        `Deck ${id.toUpperCase()} synced to ${this.engine.decks[leader].bpm.toFixed(1)} BPM`,
        id === "a" ? "hazard" : "cyan",
      );
      this.advanceCoachOn(1);
    } else {
      toast("Both decks need an analysed track to sync", "red");
    }
  }

  private resetFx(): void {
    for (const id of DECKS) {
      const deck = this.engine.decks[id];
      const ui = this.ui[id];
      deck.fx.reset();
      deck.setFilter(0);
      ui.filter.setValue(0, true);
      ui.fxWet.setValue(0, true);
      ui.fxAmount.setValue(0.4, true);
      for (const band of EQ_BANDS) {
        deck.setEq(band.key, 0);
        ui.eq[band.key].setValue(0, true);
      }
    }
    toast("Effects, filters and EQ reset", "green");
  }

  /** Beginner assist: syncs, starts the incoming deck and performs the blend. */
  private toggleAutomix(): void {
    if (this.automix) {
      this.cancelAutomix("Smooth mix stopped");
      return;
    }
    const from: DeckId = this.engine.crossfaderValue <= 0 ? "a" : "b";
    const to: DeckId = from === "a" ? "b" : "a";
    const fromDeck = this.engine.decks[from];
    const toDeck = this.engine.decks[to];
    if (!fromDeck.track || !toDeck.track) {
      toast("Smooth mix needs a track on both decks", "red");
      return;
    }
    if (!fromDeck.isPlaying) {
      toast(`Start deck ${from.toUpperCase()} first, then smooth mix into ${to.toUpperCase()}`, "red");
      return;
    }

    this.engine.sync(to, from);
    this.tempoMaster = from;
    this.ui[to].pitch.setValue(0, true);
    // The incoming bassline stays out until the swap point; two basslines at
    // once is the single most common beginner mistake.
    toDeck.setEq("low", -26);
    this.ui[to].eq.low.setValue(-26, true);
    if (!toDeck.isPlaying) toDeck.play();

    const beatSeconds = fromDeck.bpm > 0 ? 60 / fromDeck.bpm : 0.5;
    this.automix = {
      from,
      to,
      startedAt: performance.now(),
      durationMs: AUTOMIX_BEATS * beatSeconds * 1000,
    };
    setAttr(this.automixBtn, "aria-pressed", "true");
    this.advanceCoachOn(4);
  }

  private cancelAutomix(message: string): void {
    if (!this.automix) return;
    this.automix = null;
    setAttr(this.automixBtn, "aria-pressed", "false");
    toast(message);
  }

  private updateAutomix(now: number): void {
    const run = this.automix;
    if (!run) return;
    const progress = Math.min(1, (now - run.startedAt) / run.durationMs);
    const value = run.from === "a" ? -1 + progress * 2 : 1 - progress * 2;
    this.engine.setCrossfader(value);
    this.crossfader.setValue(value, true);

    // Bass swap across the middle of the transition.
    const swap = Math.min(1, Math.max(0, (progress - 0.3) / 0.5));
    const outgoing = -26 * swap;
    const incoming = -26 * (1 - swap);
    this.engine.decks[run.from].setEq("low", outgoing);
    this.ui[run.from].eq.low.setValue(outgoing, true);
    this.engine.decks[run.to].setEq("low", incoming);
    this.ui[run.to].eq.low.setValue(incoming, true);

    const beatsLeft = Math.ceil((1 - progress) * AUTOMIX_BEATS);
    setText(
      this.automixHint,
      progress >= 1
        ? `${run.to.toUpperCase()} IS LIVE`
        : `${run.from.toUpperCase()} → ${run.to.toUpperCase()} · ${beatsLeft} BEATS`,
    );

    if (progress >= 1) {
      this.engine.decks[run.from].stop();
      this.engine.decks[run.from].setEq("low", 0);
      this.ui[run.from].eq.low.setValue(0, true);
      this.automix = null;
      setAttr(this.automixBtn, "aria-pressed", "false");
      toast(`Deck ${run.to.toUpperCase()} is live. Nicely done`, "green");
    }
  }

  private async toggleRecording(): Promise<void> {
    if (this.engine.isRecording) {
      const blob = await this.engine.stopRecording();
      setAttr(this.recBtn, "aria-pressed", "false");
      if (!blob) return;
      if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = URL.createObjectURL(blob);
      this.recDownload.href = this.objectUrl;
      this.recDownload.download = blob.type.includes("mp4")
        ? "kombine-mix.m4a"
        : "kombine-mix.webm";
      this.recDownload.classList.remove("is-hidden");
      toast("Mix ready. Tap SAVE MIX to download", "green");
      return;
    }
    if (!this.engine.recordingMime) {
      toast("This browser cannot record audio", "red");
      return;
    }
    if (this.engine.startRecording()) {
      setAttr(this.recBtn, "aria-pressed", "true");
      this.recDownload.classList.add("is-hidden");
      toast("Recording the master output", "red");
    }
  }

  /* ═══════════════════════════ loading ═══════════════════════════ */

  async loadFiles(files: File[], target: DeckId): Promise<void> {
    let deckId = target;
    for (const file of files.slice(0, 2)) {
      const megabytes = file.size / (1024 * 1024);
      toast(
        `Reading ${file.name} (${megabytes.toFixed(1)} MB) into deck ${deckId.toUpperCase()}`,
        deckId === "a" ? "hazard" : "cyan",
      );
      await this.loadInto(deckId, () => loadFile(this.engine.ctx, file), file.name);
      deckId = deckId === "a" ? "b" : "a";
    }
  }

  async loadDemoSet(log?: (line: string) => void): Promise<void> {
    const specs = demoTracks();
    for (let i = 0; i < Math.min(2, specs.length); i++) {
      const spec = specs[i];
      if (!spec) continue;
      const id: DeckId = i === 0 ? "a" : "b";
      log?.(`SYNTHESISING ${spec.title} · ${spec.bpm} BPM`);
      await this.loadInto(id, () => loadDemo(spec), spec.title);
    }
  }

  private async loadInto(
    id: DeckId,
    load: () => Promise<LoadedTrack>,
    label: string,
  ): Promise<void> {
    const ui = this.ui[id];
    ui.loading = true;
    setText(ui.title, "LOADING…");
    setText(ui.sub, label.toUpperCase());
    try {
      const loaded = await load();
      this.engine.decks[id].load(loaded.track, loaded.channels);
      ui.frame.peaks = loaded.track.analysis.peaks;
      ui.overview.resize();
      this.refreshDeckChrome(id);
      toast(
        `${loaded.track.title} · ${loaded.track.analysis.bpm.toFixed(1)} BPM on deck ${id.toUpperCase()}`,
        id === "a" ? "hazard" : "cyan",
      );
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : "unknown error";
      // A decode failure needs to survive longer than a status toast, and the
      // deck itself has to say it failed rather than silently reverting.
      toast(reason, "red", 12000);
      this.refreshDeckChrome(id);
      if (!this.engine.decks[id].track) {
        setText(ui.title, "LOAD FAILED");
        setText(ui.sub, reason);
      }
    } finally {
      ui.loading = false;
    }
  }

  /** Resets everything about a deck's chrome that only changes on load/eject. */
  private refreshDeckChrome(id: DeckId): void {
    const ui = this.ui[id];
    const deck = this.engine.decks[id];
    const track = deck.track;
    if (!track) {
      ui.frame.peaks = null;
      setText(ui.title, "NO TRACK");
      setText(ui.sub, "no track loaded");
      setAttr(ui.waveBox, "data-loaded", "false");
      for (const pad of ui.cuePads) {
        pad.setState("empty");
        pad.setSub("SET");
      }
      return;
    }
    setText(ui.title, track.title);
    const confidence = track.analysis.bpmConfidence;
    setText(
      ui.sub,
      `${formatTime(track.duration)} · ${track.analysis.bpm.toFixed(1)} BPM${
        confidence < 0.15 ? " · GRID UNSURE" : ""
      }`,
    );
    setAttr(ui.waveBox, "data-loaded", "true");
    for (const pad of ui.cuePads) {
      pad.setState("empty");
      pad.setSub("SET");
    }
  }

  /* ═══════════════════════════ coach ═══════════════════════════ */

  private renderCoach(): void {
    const step = COACH_STEPS[this.coachStep];
    const done = this.coachStep >= COACH_STEPS.length || !step;
    this.coachHost.hidden = done;
    this.appRoot.dataset.mode = done ? "pro" : "beginner";
    if (step) setText(this.coachText, step);
  }

  private nextCoach(): void {
    this.coachStep = Math.min(COACH_STEPS.length, this.coachStep + 1);
    window.localStorage.setItem(COACH_KEY, String(this.coachStep));
    this.renderCoach();
  }

  /** Advances the coach only if the user just did the thing it asked for. */
  private advanceCoachOn(step: number): void {
    if (this.coachStep === step) this.nextCoach();
  }

  /* ═══════════════════════════ frame loop ═══════════════════════════ */

  start(): void {
    this.resize();
    const tick = (now: number) => {
      this.frame(now);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  private resize(): void {
    for (const id of DECKS) {
      const ui = this.ui[id];
      ui.wave.resize();
      ui.overview.resize();
      ui.vu.resize();
      ui.jog.resize();
    }
    this.masterVu.resize();
    this.phaseMeter.resize();
  }

  private frame(now: number): void {
    const dt = Math.min(0.05, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;

    this.updateAutomix(now);

    for (const id of DECKS) this.updateDeck(id, dt);

    this.phaseMeter.render(this.ui.a.phase, this.ui.b.phase);
    this.engine.readMasterLevel(this.masterLevelFrame);
    this.masterVu.render(this.masterLevelFrame);

    const master = this.engine.decks[this.tempoMaster];
    setText(this.masterBpmOut, formatBpm(master.bpm));

    if (this.engine.isRecording) {
      setText(this.recTime, formatClock(this.engine.recordingSeconds));
    }
  }

  private updateDeck(id: DeckId, dt: number): void {
    const deck = this.engine.decks[id];
    const ui = this.ui[id];

    // The ride is stepped here rather than scheduled on the AudioParam so the
    // sync ratio stays the single source of truth: BPM readout, beat grid and
    // beat-synced echo all follow it for free.
    deck.advanceGlide();

    deck.readLevel(ui.level);
    deck.writeState(ui.state, ui.level);
    const state = ui.state;
    const track = state.track;

    // Waveform frame — mutated in place; nothing here allocates.
    const frame = ui.frame;
    frame.position = state.position;
    frame.duration = track?.duration ?? 0;
    frame.bpm = track?.analysis.bpm ?? 120;
    frame.beatOffset = track?.analysis.beatOffset ?? 0;
    frame.secondsPerScreen = this.secondsPerScreen;
    frame.loop = state.loop;
    frame.cues = state.cues;
    frame.playing = state.playing;
    frame.master = this.tempoMaster === id;
    ui.wave.render(frame);
    ui.overview.render(frame);
    ui.vu.render(ui.level);

    // The platter turns at the audio rate so a stall or a scratch is visible.
    ui.angle = (ui.angle + (state.rate * dt * Math.PI * 2) / 1.8) % (Math.PI * 2);
    const jogState = ui.jogState;
    jogState.loaded = track !== null;
    jogState.playing = state.playing;
    jogState.angle = ui.angle;
    jogState.position = state.position;
    jogState.duration = track?.duration ?? 0;
    jogState.scratching = state.scratching;
    jogState.bend = state.playing ? Math.max(-1, Math.min(1, state.rate / deck.nominalRate - 1)) : 0;
    ui.jog.render(jogState);

    const phase = ui.phase;
    phase.bpm = state.bpm;
    phase.phase = state.beatPhase;
    phase.playing = state.playing;
    phase.drift = this.engine.drift(id, ui.other);

    setText(ui.bpmOut, formatBpm(state.bpm));
    setText(ui.pitchOut, `${formatSigned(state.pitch)}%`);
    setText(ui.posOut, formatTime(state.position));
    const remain = Math.max(0, (track?.duration ?? 0) - state.position);
    setText(ui.remainOut, formatTime(remain));
    setAttr(ui.remainWrap, "data-warn", String(track !== null && remain <= REMAIN_WARN));
    setAttr(ui.playBtn, "aria-pressed", String(state.playing));
    setAttr(ui.syncBtn, "aria-pressed", String(state.synced));
    setAttr(ui.syncBtn, "data-riding", String(deck.isRidingTempo));

    for (let i = 0; i < ui.cuePads.length; i++) {
      const pad = ui.cuePads[i];
      if (!pad) continue;
      const cue = state.cues[i];
      if (cue == null) {
        pad.setState(track ? "idle" : "empty");
        pad.setSub(track ? "SET" : "—");
      } else {
        const near = Math.abs(state.position - cue) < 0.12;
        pad.setState(near ? "active" : "armed");
        pad.setSub(formatTime(cue));
      }
    }

    for (let i = 0; i < ui.loopPads.length; i++) {
      const pad = ui.loopPads[i];
      const beats = LOOP_BEATS[i];
      if (!pad || beats === undefined) continue;
      pad.setState(state.loop.enabled && state.loop.beats === beats ? "active" : "idle");
    }
    ui.loopCtl.exit.setState(state.loop.enabled ? "armed" : "idle");
    ui.loopCtl.halve.setState(state.loop.enabled ? "idle" : "disabled");
    ui.loopCtl.double.setState(state.loop.enabled ? "idle" : "disabled");

    const selected = deck.fx.selected;
    let hint = "no effect selected · tap a pad";
    for (let i = 0; i < ui.fxPads.length; i++) {
      const pad = ui.fxPads[i];
      const descriptor = FX[i];
      if (!pad || !descriptor) continue;
      const active = selected === descriptor.id;
      pad.setState(active ? "active" : "idle");
      if (active) hint = `${descriptor.label} · AMOUNT = ${descriptor.hint}`;
    }
    setText(ui.fxHint, hint);
  }
}

/* ═══════════════════════════ boot ═══════════════════════════ */

const bootPanel = el("boot");
const bootLog = el("boot-log");

function log(line: string): void {
  const li = document.createElement("li");
  li.className = "boot__logline";
  li.textContent = line;
  bootLog.append(li);
  while (bootLog.children.length > 6) bootLog.firstElementChild?.remove();
}

let booting = false;

async function boot(mode: "demo" | "files"): Promise<void> {
  if (booting) return;
  booting = true;
  try {
    log("AUDIO CORE · STARTING");
    const engine = await Engine.create();
    await engine.resume();
    log(`AUDIO CORE · ${engine.ctx.sampleRate} Hz · WORKLET ONLINE`);

    log("BUILDING SAMPLER KIT");
    engine.loadKit(await renderSamplerKit(engine.ctx.sampleRate));

    const app = new App(engine);
    if (mode === "demo") await app.loadDemoSet(log);
    log("READY");

    // Taken out of the document rather than hidden with a class: the overlay is
    // single-use, and no stylesheet at any breakpoint can resurrect it over the
    // console this way.
    bootPanel.remove();
    app.start();

    if (mode === "files") {
      toast("Pick a track for deck A, then deck B", "cyan");
    }
  } catch (error) {
    booting = false;
    const reason = error instanceof Error ? error.message : String(error);
    // A one-line mono log entry is the wrong place for a sentence explaining how
    // to fix a secure-context problem, so the fault takes over the lede.
    const lede = bootPanel.querySelector(".boot__lede");
    if (lede) lede.textContent = reason;
    bootPanel.dataset.fault = "true";
    log("FAULT · AUDIO CORE DID NOT START");
    log("FIX THE ABOVE, THEN TAP TO RETRY");
  }
}

el("btn-boot-demo").addEventListener("click", () => void boot("demo"));
el("btn-boot-files").addEventListener("click", () => void boot("files"));
