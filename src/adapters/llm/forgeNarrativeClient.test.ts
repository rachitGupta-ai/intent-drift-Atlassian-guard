/**
 * The narrative client: the `@forge/llm` mapping for the optional explanation summary (Req 14.2).
 *
 * The only thing this adapter decides is how a `NarrativePrompt` becomes a chat request and how a
 * chat reply becomes a `NarrativeReply`. The distinction that matters is `usage`: a reply that
 * reported none must not be forwarded as zero, because the generator charges an unreported call
 * the worst case rather than guessing downwards about money already spent.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/llm', () => ({ chat: vi.fn(), list: vi.fn(), stream: vi.fn() }));

import type { NarrativePrompt } from '../../services/explanationGenerator';

import type { ForgeLlmChatPrompt, ForgeLlmChatResponse } from './forgeLlmProvider';
import { createForgeNarrativeClient } from './forgeNarrativeClient';

const PROMPT: NarrativePrompt = {
  model: 'claude-sonnet',
  system: 'you summarize',
  user: 'the template',
  maxOutputTokens: 320,
};

const clientOf = (response: ForgeLlmChatResponse) => {
  const sent: ForgeLlmChatPrompt[] = [];

  return {
    sent,
    client: {
      chat: async (prompt: ForgeLlmChatPrompt): Promise<ForgeLlmChatResponse> => {
        sent.push(prompt);

        return response;
      },
      list: async () => ({ models: [] }),
    },
  };
};

describe('createForgeNarrativeClient', () => {
  it('sends the system and user turns with a zero temperature', async () => {
    const { client, sent } = clientOf({
      choices: [{ message: { content: 'one paragraph' } }],
    });

    const reply = await createForgeNarrativeClient({ client }).summarize(PROMPT);

    expect(reply.text).toBe('one paragraph');
    expect(sent[0]).toEqual({
      model: 'claude-sonnet',
      messages: [
        { role: 'system', content: 'you summarize' },
        { role: 'user', content: 'the template' },
      ],
      temperature: 0,
      max_completion_tokens: 320,
    });
  });

  it('forwards reported usage', async () => {
    const { client } = clientOf({
      choices: [{ message: { content: 'text' } }],
      usage: { input_tokens: 120, output_tokens: 40 },
    });

    const reply = await createForgeNarrativeClient({ client }).summarize(PROMPT);

    expect(reply.usage).toEqual({ inputTokens: 120, outputTokens: 40 });
  });

  it('omits usage the reply did not report, rather than reporting zero', async () => {
    const { client } = clientOf({ choices: [{ message: { content: 'text' } }] });

    const reply = await createForgeNarrativeClient({ client }).summarize(PROMPT);

    // Absent, so the generator charges the worst case: the call happened and will be billed.
    expect(reply.usage).toBeUndefined();
  });

  it('reports an unusable reply as no text rather than as an empty string', async () => {
    const { client } = clientOf({ choices: [] });

    await expect(createForgeNarrativeClient({ client }).summarize(PROMPT)).resolves.toEqual({
      text: null,
    });
  });

  it('lets a rejection through for the generator to classify', async () => {
    const client = {
      chat: async (): Promise<ForgeLlmChatResponse> => {
        throw new Error('platform refused');
      },
      list: async () => ({ models: [] }),
    };

    await expect(createForgeNarrativeClient({ client }).summarize(PROMPT)).rejects.toThrow();
  });
});
