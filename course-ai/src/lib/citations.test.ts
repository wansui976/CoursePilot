import { describe, expect, it } from "vitest";
import {
  checkCitations,
  countUnmatched,
  EMPTY_EVIDENCE,
  evidenceFromEarlier,
  evidenceFromSources,
  findTitledSource,
  mergeEvidence,
  withoutUnverifiedLinks,
  type TurnEvidence,
} from "./citations";

const V1 = { video_id: "v1", course_id: "c1", title: "第一讲 先验" };
const V2 = { video_id: "v2", course_id: "c1", title: "第二讲 似然" };

const at = (video_id: string | null, start: number, end = start) => ({
  video_id,
  start_ms: start * 1000,
  end_ms: end * 1000,
});

const evidence = (...spans: TurnEvidence["spans"]) => mergeEvidence(EMPTY_EVIDENCE, spans, [V1, V2]);

/** 「12:34 verified v1」这样的一行，断言时一眼看得清。 */
function summary(answer: string, ...args: [TurnEvidence, (string | null)?, number[]?]) {
  return checkCitations(answer, ...args).map((c) =>
    [c.ms / 1000, c.status, c.video?.video_id].filter((part) => part !== undefined).join(" "),
  );
}

describe("checkCitations", () => {
  it("依据里有的核对通过，编出来的对不上", () => {
    expect(summary("先验在 [01:10] 讲，似然在 [09:09]。", evidence(at("v1", 70)), "v1")).toEqual([
      "70 verified v1",
      "549 unmatched",
    ]);
  });

  it("差一秒也不算：材料里的时间是照抄的，放宽了编造的就容易蒙对", () => {
    expect(summary("[01:10] [01:11] [01:09]", evidence(at("v1", 70)), "v1")).toEqual([
      "70 verified v1",
      "71 unmatched",
      "69 unmatched",
    ]);
  });

  it("落在读过的那段区间里就算有依据", () => {
    const seen = evidence(at("v1", 60, 120));
    expect(summary("[01:30] 和 [02:30]", seen, "v1")).toEqual(["90 verified v1", "150 unmatched"]);
  });

  it("一小时以上的两种写法都认", () => {
    const seen = evidence(at("v1", 5570));
    expect(summary("[1:32:50] 与 92:50", seen, "v1")).toEqual(["5570 verified v1"]);
  });

  it("只在别的视频里有的时间，归到那个视频", () => {
    expect(summary("另一节课 [05:10] 讲过", evidence(at("v2", 310)), "v1")).toEqual([
      "310 verified v2",
    ]);
  });

  it("两个视频都有时，按紧挨着的标题定；没写标题就算当前视频的", () => {
    const seen = evidence(at("v1", 310), at("v2", 310));
    expect(summary("《第二讲 似然》[05:10] 讲了定义", seen, "v1")).toEqual(["310 verified v2"]);
    expect(summary("这里 [05:10] 讲了定义", seen, "v1")).toEqual(["310 verified v1"]);
  });

  it("明写了标题就只认那个视频，恰好别处也有同一时间不算对上", () => {
    expect(summary("《第二讲 似然》[05:10]", evidence(at("v1", 310)), "v1")).toEqual([
      "310 unmatched",
    ]);
  });

  it("前面提过别的视频，不影响后面说当前视频的时间", () => {
    const seen = evidence(at("v1", 310));
    expect(summary("《第二讲 似然》给过定义，这节课 [05:10] 又用到", seen, "v1")).toEqual([
      "310 verified v1",
    ]);
  });

  it("没有当前视频、又分不清是哪个视频时，不给跳转也不说它是错的", () => {
    const seen = evidence(at("v1", 310), at("v2", 310));
    expect(summary("[05:10] 讲过", seen, null)).toEqual(["310 unlocated"]);
    // 上面的小标题能说明在讲哪个视频。
    expect(summary("### 第二讲 似然\n- [05:10] 讲过", seen, null)).toEqual(["310 verified v2"]);
    // 用户自己说的时间，材料里没写是哪个视频。
    expect(summary("[05:10]", evidence(at(null, 310)), null)).toEqual(["310 unlocated"]);
  });

  it("同名的视频不会互相顶替", () => {
    const twin = { video_id: "v3", course_id: "c2", title: "第一讲 先验" };
    const seen = mergeEvidence(evidence(at("v3", 310)), [], [twin]);
    expect(summary("《第一讲 先验》[05:10]", seen, null)).toEqual(["310 verified v3"]);
  });

  it("同一时间在两处指向不同视频时分不开，都不给跳转", () => {
    const seen = evidence(at("v1", 310), at("v2", 310));
    expect(summary("《第一讲 先验》[05:10]，《第二讲 似然》[05:10]", seen, null)).toEqual([
      "310 unlocated",
    ]);
  });

  it("进了回收站的视频打不开，不给跳转", () => {
    const seen = mergeEvidence(EMPTY_EVIDENCE, [at("gone", 310)], []);
    expect(summary("[05:10]", seen, "v1")).toEqual(["310 unlocated"]);
  });

  it("导航的目标不是出处，不说它没有依据", () => {
    expect(summary("已定位到 [20:00]", evidence(), "v1", [1_200_000])).toEqual(["1200 unlocated"]);
  });

  it("比分、比例和超出范围的数字不当成时间", () => {
    expect(summary("3:2、16:9、12:75、1234:56", evidence(), "v1")).toEqual([]);
    expect(summary("[00:00] 开场", evidence(at("v1", 0)), "v1")).toEqual(["0 verified v1"]);
  });
});

describe("前几轮的出处", () => {
  it("核对通过的可以再次引用，没通过的不行", () => {
    const earlier = [
      checkCitations("[01:10] [09:09]", evidence(at("v1", 70)), "v1"),
      undefined,
    ];
    expect(summary("[01:10] [09:09]", evidenceFromEarlier(earlier), "v2")).toEqual([
      "70 verified v1",
      "549 unmatched",
    ]);
  });
});

describe("countUnmatched", () => {
  it("只数方括号里的，同一处只算一次", () => {
    const text = "[09:09] 讲过，后面 [09:09] 又提到；今晚 19:30 复习";
    expect(countUnmatched(text, checkCitations(text, evidence(), "v1"))).toBe(1);
    expect(countUnmatched(text, undefined)).toBe(0);
  });
});

describe("withoutUnverifiedLinks", () => {
  const text = "先验 [01:10]，似然 [05:10]，瞎编 [09:09]";
  const checked = checkCitations(text, evidence(at("v1", 70), at("v2", 310)), "v1");

  it("复制时只拆掉没有依据的", () => {
    expect(withoutUnverifiedLinks(text, checked)).toBe("先验 [01:10]，似然 [05:10]，瞎编 09:09");
  });

  it("存进笔记时，别的视频里的时间也拆掉：笔记里的时间一律跳到笔记所在的视频", () => {
    expect(withoutUnverifiedLinks(text, checked, "v1")).toBe("先验 [01:10]，似然 05:10，瞎编 09:09");
  });

  it("没核对过的旧回答原样返回", () => {
    expect(withoutUnverifiedLinks(text, undefined, "v1")).toBe(text);
  });
});

describe("课程问答的来源", () => {
  const sources = evidenceFromSources([
    {
      index: 1,
      text: "先验",
      start_ms: 65_400,
      end_ms: 70_000,
      video_id: "v1",
      video_title: "第一讲 先验",
    },
  ]);

  it("标题和时间都对得上才算", () => {
    expect(findTitledSource("第一讲 先验", 65_000, sources)?.video_id).toBe("v1");
    // 来源从 01:05 讲到 01:10，标给模型的只有 01:05。
    expect(findTitledSource("第一讲 先验", 68_000, sources)).toBeNull();
    expect(findTitledSource("第一讲 先验", 90_000, sources)).toBeNull();
    expect(findTitledSource("第二讲 似然", 65_000, sources)).toBeNull();
  });
});
