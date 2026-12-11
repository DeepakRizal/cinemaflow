import { GoogleGenAI } from '@google/genai';
import { SUPPORTED_LANGUAGES, sanitizeSubtitleText } from '@cinemaflow/shared';

export interface TranslationResult {
  translatedText: string;
  inputTokens: number;
  outputTokens: number;
}

export interface TranslationProvider {
  translateSegment(params: {
    text: string;
    targetLanguage: string;
    sourceLanguage?: string;
  }): Promise<TranslationResult | null>;
}

export class GeminiTranslationProvider implements TranslationProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private client: GoogleGenAI | null = null;

  constructor(params: { apiKey: string; model: string }) {
    this.apiKey = params.apiKey;
    this.model = params.model;
  }

  private getClient(): GoogleGenAI {
    if (!this.client) {
      this.client = new GoogleGenAI({ apiKey: this.apiKey });
    }
    return this.client;
  }

  public async translateSegment(params: {
    text: string;
    targetLanguage: string;
    sourceLanguage?: string;
  }): Promise<TranslationResult | null> {
    if (!this.apiKey || !params.text.trim()) return null;
    if (!params.targetLanguage || params.targetLanguage === 'none') return null;

    const targetOption = SUPPORTED_LANGUAGES.find((l) => l.code === params.targetLanguage);
    const targetName = targetOption?.name ?? params.targetLanguage;

    try {
      const response = await this.getClient().models.generateContent({
        model: this.model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: `Translate the following movie subtitle dialogue into ${targetName}. Preserve the conversational tone, idiomatic meaning, and brevity. If the text is already in ${targetName}, return it naturally in ${targetName}. Return ONLY the translated subtitle line without quotes or notes.\n\nDialogue: ${params.text}`,
              },
            ],
          },
        ],
        config: {
          temperature: 0.1,
        },
      });

      const translatedText = sanitizeSubtitleText(response.text ?? '');
      if (!translatedText) return null;

      return {
        translatedText,
        inputTokens: response.usageMetadata?.promptTokenCount ?? Math.ceil(params.text.length / 4),
        outputTokens:
          response.usageMetadata?.candidatesTokenCount ?? Math.ceil(translatedText.length / 4),
      };
    } catch {
      // Keep translation failures isolated so original captions are never destroyed
      return null;
    }
  }
}

