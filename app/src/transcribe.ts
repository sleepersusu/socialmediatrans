import OpenCC from "opencc-js";

const toTraditional = OpenCC.Converter({ from: "cn", to: "tw" });

export interface Transcription {
  text: string;
  language?: string;
  seconds?: number;
}

export type Transcriber = (audio: Uint8Array) => Promise<Transcription>;

export function workersAiWhisper(ai: Ai): Transcriber {
  return async (audio) => {
    const output = (await ai.run("@cf/openai/whisper-large-v3-turbo", {
      audio: Buffer.from(audio).toString("base64"),
      vad_filter: true, // 略過沒人說話的片段
      condition_on_previous_text: false, // 避免同一句不斷重複
    })) as { text?: string; transcription_info?: { language?: string; duration?: number } };
    const info = output.transcription_info;
    return { text: (output.text ?? "").trim(), language: info?.language, seconds: info?.duration };
  };
}

// 中文一律轉成台灣繁體，只換字形；其他語言原樣保留
export function normalizeChinese({ text, language }: Transcription) {
  return { text: language?.startsWith("zh") ? toTraditional(text) : text, language };
}
