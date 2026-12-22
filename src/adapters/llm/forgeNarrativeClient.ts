/**
 * The `@forge/llm` binding for the optional explanation narrative (Req 14.2).
 *
 * `ExplanationGenerator` asks for a one-paragraph summary through {@link NarrativeLlmClient},
 * which is deliberately not `@forge/llm`-shaped: `src/services/` holds no platform import, so the
 * mapping between the generator's `NarrativePrompt` and the SDK's chat request belongs here. This
 * module is that mapping and nothing else — about twenty lines over the same
 * {@link ForgeLlmClient} the coverage provider already uses, so there is one place where the SDK's
 * chat shape is adapted and one place where its reply is read.
 *
 * ## What it does not do
 *
 * No budget, no spend accounting, no deadline, no redaction, no retry. All four live in the
 * generator, which reserves through the spend guard before calling, races the call against the
 * surface deadline, builds the prompt out of the already-redacted template, and falls back to the
 * template alone on any failure. A client that also tried to manage those would be a second
 * opinion about money and time; this one just calls and reports.
 *
 * Errors are not caught. A rejection is the generator's to classify — it maps one to
 * `LLM_INVALID_RESPONSE` and charges the worst case, because the call may well have happened —
 * and swallowing it here would turn a charged failure into a silent empty narrative.
 */

import type { NarrativePrompt, NarrativeReply } from '../../services/explanationGenerator';

import {
  defaultForgeLlmClient,
  responseText,
  type ForgeLlmClient,
} from './forgeLlmProvider';

/** Zero, for the same reason the coverage prompt uses it: the same input should vary minimally. */
const TEMPERATURE = 0;

export interface ForgeNarrativeClientOptions {
  /** Defaults to {@link defaultForgeLlmClient}. */
  readonly client?: ForgeLlmClient;
}

/** The one method the generator calls, over `@forge/llm` `chat()`. */
export interface ForgeNarrativeClient {
  summarize(prompt: NarrativePrompt): Promise<NarrativeReply>;
}

/**
 * Builds the narrative client.
 *
 * `usage` is forwarded when the reply reported it and omitted when it did not, which is the
 * distinction the generator's reconciliation depends on: a reply with no usage is charged the
 * worst case rather than zero, because the call happened and will be billed.
 */
export const createForgeNarrativeClient = (
  options: ForgeNarrativeClientOptions = {},
): ForgeNarrativeClient => {
  const client = options.client ?? defaultForgeLlmClient;

  return {
    summarize: async (prompt: NarrativePrompt): Promise<NarrativeReply> => {
      const response = await client.chat({
        model: prompt.model,
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
        temperature: TEMPERATURE,
        max_completion_tokens: prompt.maxOutputTokens,
      });

      const usage = response?.usage;
      const reported =
        usage != null && (usage.input_tokens !== undefined || usage.output_tokens !== undefined)
          ? {
              inputTokens: Number(usage.input_tokens ?? 0),
              outputTokens: Number(usage.output_tokens ?? 0),
            }
          : null;

      return {
        text: responseText(response),
        ...(reported === null ? {} : { usage: reported }),
      };
    },
  };
};
