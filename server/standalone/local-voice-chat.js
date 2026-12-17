import { createTextChatHandler } from '../providers/common/textChat.js';
import { chatSchema } from '../providers/openai/chat.js';
import { invalidCalls } from '../providers/common/textTools.js';
import { textInstructions } from '../providers/common/textInstructions.js';
import { GEV_REALTIME_TOOLS, offeredTools } from '../providers/openai/tools.js';
import { resolveOverpassUpstreams } from '../providers/overpass/constants.js';

const object = (value) =>
  value && typeof value === 'object' && !Array.isArray(value);

/** The page sends messages and nothing else; a local server gets no extras. */
function validMessages(messages) {
  if (!Array.isArray(messages) || !messages.length || messages.length > 96)
    return false;
  return messages.every(
    (message) =>
      object(message) &&
      typeof message.role === 'string' &&
      ['system', 'user', 'assistant', 'tool'].includes(message.role) &&
      (typeof message.content === 'string' ||
        Array.isArray(message.content) ||
        message.content === null) &&
      (message.tool_calls === undefined || Array.isArray(message.tool_calls)),
  );
}

/**
 * Typed and spoken turns against the machine's own model, on the same route
 * shape the cloud chat uses so the page needs no second code path. The address
 * and any key come from the local voice configuration and never reach a browser.
 */
function createLocalChatHandler({
  resolveConfig,
  fetchImpl = (...args) => fetch(...args),
  tools = GEV_REALTIME_TOOLS,
  annotationGuidance,
  overpassConfigured = () => resolveOverpassUpstreams().length > 0,
} = {}) {
  return createTextChatHandler({
    provider: 'local',
    fetchImpl,
    // A model on this machine needs no secret; a server that insists on one is
    // answered with whatever GEV_LOCAL_VOICE_KEY holds.
    resolveApiKey: () => resolveConfig().key || 'local',
    // Nothing is billed here, so only this process's own pace is protected:
    // four times the cloud OpenAI cap (OPENAI_DEFAULT_PER_MIN = 30), because a
    // spoken turn runs several calls in one breath (measured 12-17).
    providerPerMin: 120,
    resolveRateLimit: () => process.env.GEV_RATELIMIT_LOCAL_CHAT_PER_MIN,
    prepare(input) {
      const config = resolveConfig();
      if (!object(input) || !validMessages(input.messages)) return null;
      const overpass = overpassConfigured();
      return {
        endpoint: `${config.baseUrl}/v1/chat/completions`,
        headers: (key) => ({ Authorization: `Bearer ${key}` }),
        body: {
          model: config.chatModel,
          n: 1,
          stream: false,
          // Half the cloud cap (4096): a map command answers in a few lines on
          // this machine (measured 12-17), the rest stays for history.
          max_tokens: 2048,
          messages: [
            {
              role: 'system',
              content: textInstructions(annotationGuidance, { overpass }),
            },
            ...input.messages,
          ],
          tools: offeredTools(tools, { overpass }).map(
            ({ name, description, parameters }) => ({
              type: 'function',
              function: {
                name,
                description,
                parameters: chatSchema(parameters),
                strict: false,
              },
            }),
          ),
        },
      };
    },
    parse(data) {
      const choice = data?.choices?.[0];
      const raw = choice?.message;
      if (!object(raw) || raw.role !== 'assistant') return null;
      const content = {
        role: 'assistant',
        content: typeof raw.content === 'string' ? raw.content : null,
        ...(Array.isArray(raw.tool_calls) && raw.tool_calls.length
          ? { tool_calls: raw.tool_calls }
          : {}),
      };
      if (!content.content && !content.tool_calls?.length) return null;
      const calls = (content.tool_calls || []).map((call) => {
        try {
          return {
            name: call?.function?.name,
            args: JSON.parse(call?.function?.arguments),
          };
        } catch {
          return { name: call?.function?.name, parseError: true };
        }
      });
      return {
        content,
        finishReason: choice.finish_reason,
        invalidCalls: invalidCalls(
          calls,
          offeredTools(tools, { overpass: overpassConfigured() }),
        ),
      };
    },
  });
}

export { createLocalChatHandler };
