import { BiliAccount } from "@/features/library/BiliAccount";
import { OnlineAI } from "@/features/library/OnlineAI";
import { isAndroid } from "@/lib/platform";
import { engineKey, readEngine } from "@/features/player/androidEngine";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/ui/switch";
import { errorText } from "@/lib/errors";
import { ipc } from "@/lib/ipc";
import { readReminderEnabled, writeReminderEnabled } from "@/lib/studyReminder";
import { loadMiniPlayerEnabled, persistMiniPlayerEnabled } from "@/features/player/playerPrefs";
import { useBackgroundPlaybackEnabled } from "@/features/player/useBackgroundPlayback";
import { backgroundPlaybackSupported, persistBackgroundPlayback } from "@/lib/backgroundPlayback";
import { FIELD, Group, Row, SavedBadge, Select, StackRow } from "@/features/settings/primitives";
import { QUIZ_STYLES } from "@/lib/quizStyles";
import { ReviewScheduleGroup } from "@/features/settings/sections/ReviewScheduleGroup";
import { CodeRuntimeGroup } from "@/features/settings/sections/CodeRuntimeGroup";
import { NoteStampGroup } from "@/features/settings/sections/NoteStampGroup";
import type { QuizStyle } from "@/lib/types";

const DEFAULT_STYLE_KEY = "quiz_default_style";
const PROMPT_KEY = "quiz_custom_prompt";

const SEARCH_TRANSCRIPTS_KEY = "search_transcripts";

/** 学习提醒、课程页搜索范围，以及出题的默认风格和全局出题要求。 */
export function StudySection() {
  const { t } = useTranslation();
  // 课程页搜索默认只搜标题和笔记；打开后也搜文稿。课程页回来时会重新读取，不用另行通知。
  const [searchTranscripts, setSearchTranscripts] = useState(false);
  async function toggleSearchTranscripts(on: boolean) {
    setSearchTranscripts(on);
    try {
      await ipc.settings.set(SEARCH_TRANSCRIPTS_KEY, on ? "true" : "false");
    } catch (error) {
      setSearchTranscripts(!on);
      setStatus({ text: errorText(error), error: true });
    }
  }
  const [remindOn, setRemindOn] = useState(() => readReminderEnabled());
  const [miniPlayerOn, setMiniPlayerOn] = useState(() => loadMiniPlayerEnabled());
  const [copyOnline, setCopyOnline] = useState(() => localStorage.getItem("bili.copyOnline") === "1");
  const [engine, setEngine] = useState(() => isAndroid() ? readEngine() : "web");
  const backgroundPlaybackOn = useBackgroundPlaybackEnabled();
  const [style, setStyle] = useState<QuizStyle>("recall");
  const [prompt, setPrompt] = useState("");
  const [savedPrompt, setSavedPrompt] = useState("");
  const [status, setStatus] = useState<{ text: string; error: boolean }>({ text: "", error: false });

  useEffect(() => {
    let alive = true;
    void Promise.all([
      ipc.settings.get(DEFAULT_STYLE_KEY),
      ipc.settings.get(PROMPT_KEY),
      ipc.settings.get(SEARCH_TRANSCRIPTS_KEY),
    ])
      .then(([savedStyle, saved, transcripts]) => {
        if (!alive) return;
        setSearchTranscripts(transcripts === "true");
        const known = QUIZ_STYLES.find((one) => one === savedStyle);
        if (known) setStyle(known);
        setPrompt(saved ?? "");
        setSavedPrompt(saved ?? "");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  async function toggleReminder(on: boolean) {
    writeReminderEnabled(on);
    setRemindOn(on);
    if (!on) return;
    try {
      await ipc.notify(t("settings.studyReminder.enabled"), t("settings.studyReminder.enabledBody"));
    } catch {
      // 权限被拒 / 发送失败时静默：开关状态仍已保存。
    }
  }

  async function save(key: string, value: string) {
    try {
      await ipc.settings.set(key, value);
      setStatus({ text: t("settings.quiz.saved"), error: false });
    } catch (error) {
      setStatus({ text: errorText(error), error: true });
    }
  }

  return (
    <>
      <Group header={t("settings.studyReminder.title")} hint={t("settings.studyReminder.footnote")}>
        <Row label={t("settings.studyReminder.label")} hint={t("settings.studyReminder.hint")} htmlFor="study-reminder" layout="inline">
          <Switch
            id="study-reminder"
            aria-label={t("settings.studyReminder.label")}
            checked={remindOn}
            onCheckedChange={(next) => void toggleReminder(next)}
          />
        </Row>
      </Group>
      {isAndroid() && (
        <Group header={t("bilibiliOnline.title")}>
          <BiliAccount />
          <Row
            label={t("biliAccount.copyOnlineNotes")}
            hint={t("biliAccount.copyOnlineNotesHint")}
            htmlFor="bili-copy-online"
            layout="inline"
          >
            <Switch
              id="bili-copy-online"
              aria-label={t("biliAccount.copyOnlineNotes")}
              checked={copyOnline}
              onCheckedChange={(next) => {
                setCopyOnline(next);
                localStorage.setItem("bili.copyOnline", next ? "1" : "0");
              }}
            />
          </Row>
          <OnlineAI />
        </Group>
      )}
      <ReviewScheduleGroup />
      <Group header={t("settings.playback.title")}>
        <Row
          label={t("settings.playback.miniPlayer")}
          hint={t("settings.playback.miniPlayerHint")}
          htmlFor="mini-player"
          layout="inline"
        >
          <Switch
            id="mini-player"
            aria-label={t("settings.playback.miniPlayer")}
            checked={miniPlayerOn}
            onCheckedChange={(next) => {
              setMiniPlayerOn(next);
              persistMiniPlayerEnabled(next);
            }}
          />
        </Row>
        {isAndroid() && (
          <Row label={t("settings.playback.androidEngine")} htmlFor="android-engine"
            hint={t("settings.playback.androidEngineHint")}>
            <Select id="android-engine" value={engine}
              onChange={(event) => { setEngine(event.target.value); localStorage.setItem(engineKey, event.target.value); }}>
              <option value="web">{t("settings.playback.androidEngineWeb")}</option>
              <option value="auto">{t("settings.playback.androidEngineAuto")}</option>
              <option value="force">{t("settings.playback.androidEngineForce")}</option>
            </Select>
          </Row>
        )}
        {backgroundPlaybackSupported() && (
          <Row
            label={t("settings.playback.background")}
            hint={t("settings.playback.backgroundHint")}
            htmlFor="background-playback"
            layout="inline"
          >
            <Switch
              id="background-playback"
              aria-label={t("settings.playback.background")}
              checked={backgroundPlaybackOn}
              onCheckedChange={persistBackgroundPlayback}
            />
          </Row>
        )}
      </Group>
      <NoteStampGroup />
      <CodeRuntimeGroup />
      <Group header={t("settings.search.title")} hint={t("settings.search.footnote")}>
        <Row
          label={t("settings.search.transcripts")}
          hint={t("settings.search.transcriptsHint")}
          htmlFor="search-transcripts"
          layout="inline"
        >
          <Switch
            id="search-transcripts"
            aria-label={t("settings.search.transcripts")}
            checked={searchTranscripts}
            onCheckedChange={(next) => void toggleSearchTranscripts(next)}
          />
        </Row>
      </Group>
      <Group header={t("settings.quiz.title")} footnote={<SavedBadge text={status.text} isError={status.error} />}>
        <Row label={t("settings.quiz.defaultStyle")} hint={t("settings.quiz.defaultStyleHint")} htmlFor="quiz-default-style">
          <Select
            id="quiz-default-style"
            value={style}
            onChange={(event) => {
              const next = event.target.value as QuizStyle;
              setStyle(next);
              void save(DEFAULT_STYLE_KEY, next);
            }}
          >
            {QUIZ_STYLES.map((value) => (
              <option key={value} value={value}>
                {t(`quiz.styles.${value}`)}
              </option>
            ))}
          </Select>
        </Row>
        <StackRow label={t("settings.quiz.prompt")} hint={t("settings.quiz.promptHint")} htmlFor="quiz-custom-prompt">
          <textarea
            id="quiz-custom-prompt"
            className={`${FIELD} min-h-[88px] resize-y`}
            value={prompt}
            placeholder={t("settings.quiz.promptPlaceholder")}
            onChange={(event) => setPrompt(event.target.value)}
            onBlur={() => {
              const next = prompt.trim();
              if (next === savedPrompt.trim()) return;
              setSavedPrompt(next);
              void save(PROMPT_KEY, next);
            }}
          />
        </StackRow>
      </Group>
    </>
  );
}
