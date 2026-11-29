import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import {
  stagePosition,
  waitingPosition,
  currentStage,
  overallProgress,
  stageMessage,
  type StageJob,
} from "./pipelineProgress";

function jobs(...list: StageJob[]): Record<string, StageJob> {
  return Object.fromEntries(list.map((job) => [job.stage, job]));
}

const done = (stage: string): StageJob => ({ stage, status: "done", progress: 1 });

describe("处理队列的整体进度", () => {
  it("语音识别做完不等于处理完", () => {
    // 这是队列此前的核心问题：它只看 audio 和 asr，识别一结束就显示 100%，
    // 而后面还有六七个阶段在跑。
    const state = jobs(
      done("audio"),
      done("asr"),
      { stage: "chapters", status: "running", progress: 0.5 },
      { stage: "summary", status: "pending", progress: 0 },
      { stage: "notes", status: "pending", progress: 0 },
      { stage: "quiz", status: "pending", progress: 0 },
      { stage: "mindmap", status: "pending", progress: 0 },
    );

    expect(overallProgress(state)).toBeLessThan(0.5);
    expect(currentStage(state)?.stage).toBe("chapters");
  });

  it("阶段内的进度会推动整体进度", () => {
    const before = jobs(done("audio"), {
      stage: "asr",
      status: "running",
      progress: 0.9,
    });
    const after = jobs(done("audio"), {
      stage: "asr",
      status: "running",
      progress: 0.99,
    });

    // AI 纠错那一段现在逐批上报，整体进度也就跟着走，而不是长时间不动。
    expect(overallProgress(after)).toBeGreaterThan(overallProgress(before));
  });

  it("跳过的阶段按做完算", () => {
    // 没配大模型时那五步整体跳过。若按未完成计，视频会永远停在四成，
    // 可它其实已经处理到头了。
    const state = jobs(
      done("audio"),
      done("asr"),
      { stage: "chapters", status: "canceled", progress: 0 },
      { stage: "summary", status: "canceled", progress: 0 },
    );

    expect(overallProgress(state)).toBe(1);
  });

  it("失败的阶段不计入完成度，且会盖过后面还没开始的阶段", () => {
    // 失败的那一步排在待处理的前面：要显示的是错误原因，而不是「生成脑图 等待中」。
    const state = jobs(
      done("audio"),
      { stage: "asr", status: "failed", progress: 0, message: "识别服务返回 500" },
      { stage: "mindmap", status: "pending", progress: 0 },
    );

    expect(overallProgress(state)).toBeCloseTo(1 / 3);
    expect(currentStage(state)?.stage).toBe("asr");
    expect(stageMessage(currentStage(state))).toBe("识别服务返回 500");
  });

  it("待处理的阶段按流水线顺序挑，不按对象键的顺序", () => {
    // 都还没开始时，该显示的是「生成章节」而不是排在它后面的任何一个。
    // 键的插入顺序刻意反着来，逼出真正的排序。
    const state = jobs(
      { stage: "mindmap", status: "pending", progress: 0 },
      { stage: "quiz", status: "pending", progress: 0 },
      { stage: "chapters", status: "pending", progress: 0 },
      done("audio"),
      done("asr"),
    );

    expect(currentStage(state)?.stage).toBe("chapters");
  });

  it("正在跑的阶段优先于还没开始的", () => {
    const state = jobs(
      done("audio"),
      { stage: "asr", status: "running", progress: 0.3 },
      { stage: "summary", status: "pending", progress: 0 },
    );

    expect(currentStage(state)?.stage).toBe("asr");
  });

  it("没有细节时退回阶段名，而不是显示后端的英文 stage", () => {
    expect(stageMessage({ stage: "quiz", status: "running", progress: 0.5 })).toBe(
      "生成练习题",
    );
    expect(
      stageMessage({
        stage: "asr",
        status: "running",
        progress: 0.93,
        message: "AI 纠正文稿 3/12 段",
      }),
    ).toBe("AI 纠正文稿 3/12 段");
  });

  it("本地识别的进度带上模型名，英文界面也翻得出来", () => {
    const job: StageJob = {
      stage: "asr",
      status: "running",
      progress: 0.4,
      message: "本地识别中（sensevoice，zh）",
    };
    // 模型 id、语言代码换成界面上的名字。
    expect(stageMessage(job, i18n.getFixedT("zh-CN"))).toBe("本地识别中（SenseVoice，中文）");
    expect(stageMessage(job, i18n.getFixedT("en"))).toBe("Transcribing locally (SenseVoice, Chinese)");
    expect(
      stageMessage({ ...job, message: "本地识别中（large-v3-turbo，auto）" }, i18n.getFixedT("zh-CN")),
    ).toBe("本地识别中（Whisper large-v3-turbo，自动检测）");
    // 手机内存放不下选中的模型时换了一个，要说清原因。
    expect(
      stageMessage({ ...job, message: "内存不够跑 qwen3-asr，改用 sensevoice" }, i18n.getFixedT("en")),
    ).toBe("Not enough memory for Qwen3-ASR, using SenseVoice");
    // 旧版本留在任务记录里的文案照样认得。
    expect(
      stageMessage({ ...job, message: "Whisper 识别中（zh）" }, i18n.getFixedT("en")),
    ).toBe("Transcribing with Whisper (zh)");
  });

  it("says a video is queued, for a free processing slot or for local recognition", () => {
    const job = { stage: "crop", status: "pending", progress: 0, message: "排队等待处理（同时最多 2 个视频）" };
    expect(stageMessage(job, i18n.getFixedT("zh-CN"))).toBe("排队等待处理（同时最多 2 个视频）");
    expect(stageMessage(job, i18n.getFixedT("en"))).toBe("Queued (up to 2 videos at once)");
    const asr = { stage: "asr", status: "running", progress: 0.18, message: "排队等待本地识别" };
    expect(stageMessage(asr, i18n.getFixedT("zh-CN"))).toBe("排队等待本地识别（另一个视频正在识别）");
    expect(stageMessage(asr, i18n.getFixedT("en"))).toBe(
      "Waiting for local recognition (another video is being recognized)",
    );
  });

  it("桌面 Qwen3-ASR 的进度带上实际用的显卡或 CPU", () => {
    const job: StageJob = {
      stage: "asr",
      status: "running",
      progress: 0.4,
      message: "本地识别中（qwen3-asr，zh，GPU：NVIDIA GeForce RTX 3060）",
    };
    expect(stageMessage(job, i18n.getFixedT("zh-CN"))).toBe(
      "本地识别中（Qwen3-ASR，中文，GPU：NVIDIA GeForce RTX 3060）",
    );
    expect(stageMessage(job, i18n.getFixedT("en"))).toBe(
      "Transcribing locally (Qwen3-ASR, Chinese, GPU: NVIDIA GeForce RTX 3060)",
    );
    expect(
      stageMessage({ ...job, message: "本地识别中（qwen3-asr，auto，CPU）" }, i18n.getFixedT("en")),
    ).toBe("Transcribing locally (Qwen3-ASR, Auto-detect, CPU)");
    expect(
      stageMessage({ ...job, message: "本地识别中（qwen3-asr-1.7b，zh，GPU：Apple M4）" }, i18n.getFixedT("zh-CN")),
    ).toBe("本地识别中（Qwen3-ASR 1.7B，中文，GPU：Apple M4）");
  });

  it("什么都没有时是 0，不是 NaN", () => {
    expect(overallProgress({})).toBe(0);
    expect(stageMessage(currentStage({}))).toBe("等待中");
  });

  it("英文界面翻译阶段、等待和已知的后端进度", () => {
    const t = i18n.getFixedT("en");
    expect(stageMessage(undefined, t)).toBe("Waiting");
    expect(stageMessage({ stage: "quiz", status: "pending", progress: 0 }, t)).toBe(
      "Generating quiz",
    );
    expect(
      stageMessage(
        {
          stage: "asr",
          status: "running",
          progress: 0.95,
          message: "AI 纠正文稿 3/12 段",
        },
        t,
      ),
    ).toBe("Proofreading the transcript, segment 3 of 12");
    expect(
      stageMessage(
        {
          stage: "asr",
          status: "running",
          progress: 0.5,
          message: "云端分段识别中（火山引擎），已完成 5/12 段",
        },
        t,
      ),
    ).toBe("Transcribing audio chunks with Volcengine, 5 of 12 done");
  });

  it("英文界面不会原样显示未知的中文运行细节，但失败仍保留诊断", () => {
    const t = i18n.getFixedT("en");
    expect(
      stageMessage(
        { stage: "asr", status: "running", progress: 0.4, message: "新的后端内部步骤" },
        t,
      ),
    ).toBe("Transcribing audio");
    expect(
      stageMessage(
        { stage: "asr", status: "failed", progress: 0.4, message: "provider error 500" },
        t,
      ),
    ).toBe("Transcribing audio failed: provider error 500");
  });

  it("英文界面会本地化重启中断错误", () => {
    const t = i18n.getFixedT("en");
    expect(
      stageMessage(
        {
          stage: "asr",
          status: "failed",
          progress: 0,
          message: "应用已重启，处理被中断，请重试",
        },
        t,
      ),
    ).toBe("Processing was interrupted when the app restarted. Retry this task.");
  });
});

describe("旧任务的失败原因", () => {
  it("去掉旧版后端加的「pipeline error: 」前缀", () => {
    expect(
      stageMessage({ stage: "asr", status: "failed", progress: 0.4, message: "pipeline error: volcengine submit 失败" }),
    ).toBe("volcengine submit 失败");
  });
});

describe("走到第几步", () => {
  it("按流水线顺序数，当前阶段取正在跑的那一个", () => {
    expect(
      stagePosition({
        asr: { stage: "asr", status: "running", progress: 0.4 },
        audio: { stage: "audio", status: "done", progress: 1 },
        crop: { stage: "crop", status: "done", progress: 1 },
        chapters: { stage: "chapters", status: "pending", progress: 0 },
      }),
    ).toEqual({ index: 3, total: 4 });
  });

  it("还没有任何阶段时不给步数", () => {
    expect(stagePosition({})).toBeNull();
  });
});

describe("排队名次", () => {
  it("从排队提示里读出第几位，并翻译成界面语言", () => {
    const job = {
      stage: "crop",
      status: "pending",
      progress: 0,
      message: "排队等待处理：第 3 位（同时最多 2 个视频）",
    };
    expect(waitingPosition(job)).toBe(3);
    expect(stageMessage(job, i18n.getFixedT("zh-CN"))).toBe("排队中，第 3 位");
    expect(stageMessage(job, i18n.getFixedT("en"))).toContain("3");
  });

  it("正在跑、或者是别的提示时不算排队", () => {
    expect(waitingPosition({ stage: "asr", status: "running", progress: 0.2, message: "语音识别中" })).toBeNull();
    expect(waitingPosition(undefined)).toBeNull();
  });
});
