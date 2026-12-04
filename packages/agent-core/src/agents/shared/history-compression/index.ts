import { generateText, type UITools } from 'ai';
import type { AgentMessage } from '../../../types/agent';
import type { AgentHost } from '../../../host/host';
import {
  PROVIDER_INSTANCE_ID_METADATA_KEY,
  UTILITY_THINKING_OVERRIDE_METADATA_KEY,
  type HostModels,
  type UtilityModelEntry,
} from '../../../host/models';

/**
 * Wide AgentMessage type accepting any tool set and any metadata shape.
 * See `serialization.ts` for the rationale — this module mirrors the
 * same widening so host-side message shapes (browser, CLI) can be
 * passed in without TypeScript variance issues.
 */
type WideAgentMessage = AgentMessage<UITools, any>;

// Import for local use + re-export so existing imports keep working.
import {
  convertAgentMessagesToCompactMessageHistoryString,
  estimateMessageTokens,
} from './serialization';
export {
  convertAgentMessagesToCompactMessageHistoryString,
  estimateMessageTokens,
};

// Re-export prompt pieces so existing imports from this module keep working.
import {
  COMPRESSION_SYSTEM_PROMPT,
  COMPRESSION_TARGET_CHARS,
  buildCompressionUserMessage,
} from './prompt';
export {
  COMPRESSION_SYSTEM_PROMPT,
  COMPRESSION_TARGET_CHARS,
  buildCompressionUserMessage,
};

// Typed builder for host-side tool part serializer registries.
export {
  defineToolPartSerializers,
  type TypedToolPartSerializers,
} from './define-tool-part-serializers';

/**
 * Ordered list of model IDs to try for history compression.
 * The first model is the primary; subsequent entries are fallbacks
 * tried in order when the previous one fails or times out.
 */
export const HISTORY_COMPRESSION_MODELS = [
  'default',
  'deepseek-v4-flash',
  'gpt-5.6-luna',
  'gemini-3.1-flash-lite',
  'claude-haiku-4.5',
] as const;

/**
 * Maximum time (ms) allowed for a single history compression attempt.
 *
 * Compression runs in the background and targets a ~30k-character
 * briefing, which reasoning models cannot produce within a few dozen
 * seconds. Too short a budget makes every attempt time out.
 */
const HISTORY_COMPRESSION_TIMEOUT_MS = 120_000;

/**
 * Grace period after aborting a timed-out compression request.
 *
 * If the provider/SDK does not settle the original request within this
 * window, stop the cascade instead of starting overlapping fallback
 * requests that can continue billing in the background.
 */
const HISTORY_COMPRESSION_ABORT_GRACE_MS = 2_000;

/** Minimum acceptable compression length; shorter results trigger a fallback. */
const COMPRESSION_MIN_LENGTH = 30;

class HistoryCompressionUnsettledTimeoutError extends Error {
  constructor(modelId: string) {
    super(
      `History compression request for ${modelId} timed out and did not settle after abort`,
    );
    this.name = 'HistoryCompressionUnsettledTimeoutError';
  }
}

/**
 * Attempts a single compression call against the given model.
 * Returns the compressed text on success, or throws on failure.
 */
const tryCompressWithModel = async (
  entry: UtilityModelEntry,
  hostModels: HostModels,
  agentInstanceId: string,
  compactHistory: string,
  previousBriefingChars: number,
  host?: AgentHost,
): Promise<string> => {
  const metadata: Record<string, unknown> = {
    $ai_span_name: 'history-compression',
    $ai_parent_id: `${agentInstanceId}`,
  };
  if (entry.providerInstanceId) {
    metadata[PROVIDER_INSTANCE_ID_METADATA_KEY] = entry.providerInstanceId;
  }
  if (entry.thinkingOverride) {
    metadata[UTILITY_THINKING_OVERRIDE_METADATA_KEY] = entry.thinkingOverride;
  }
  const modelWithOptions = await hostModels.getWithOptions(
    entry.modelId,
    `${agentInstanceId}`,
    metadata,
  );

  host?.logger.debug(
    `[history-compression] Attempting model "${entry.modelId}"` +
      ` (instance="${entry.providerInstanceId ?? 'default'}")` +
      ` for agent ${agentInstanceId}.`,
  );

  const abortController = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abortGraceTimeout: ReturnType<typeof setTimeout> | undefined;

  try {
    const generationPromise = generateText({
      model: modelWithOptions.model,
      providerOptions: modelWithOptions.providerOptions,
      headers: modelWithOptions.headers,
      abortSignal: abortController.signal,
      messages: [
        {
          role: 'system',
          content: COMPRESSION_SYSTEM_PROMPT,
        },
        {
          role: 'user',
          content: buildCompressionUserMessage(
            compactHistory,
            previousBriefingChars,
          ),
        },
      ],
      temperature: 0.1,
      maxOutputTokens: 20000,
    }).then((result) => result.text.trim());

    const timeoutResult = Symbol('history-compression-timeout');
    const timeoutPromise = new Promise<typeof timeoutResult>((resolve) => {
      timeout = setTimeout(() => {
        abortController.abort();
        resolve(timeoutResult);
      }, HISTORY_COMPRESSION_TIMEOUT_MS);
    });

    const racedResult = await Promise.race([generationPromise, timeoutPromise]);

    const compactionResult =
      racedResult === timeoutResult
        ? await Promise.race([
            generationPromise.then(
              (result) => ({ status: 'fulfilled' as const, result }),
              (error) => ({ status: 'rejected' as const, error }),
            ),
            new Promise<{ status: 'pending' }>((resolve) => {
              abortGraceTimeout = setTimeout(
                () => resolve({ status: 'pending' }),
                HISTORY_COMPRESSION_ABORT_GRACE_MS,
              );
            }),
          ]).then((settled) => {
            if (settled.status === 'fulfilled') return settled.result;
            // The rejection is our own abort; report the timeout instead
            // of the generic "This operation was aborted".
            if (settled.status === 'rejected') {
              throw new Error(
                `History compression request for ${entry.modelId} timed out after ${HISTORY_COMPRESSION_TIMEOUT_MS / 1000}s`,
              );
            }
            throw new HistoryCompressionUnsettledTimeoutError(entry.modelId);
          })
        : racedResult;

    if (compactionResult.length < COMPRESSION_MIN_LENGTH) {
      throw new Error(
        `Compression too short (${compactionResult.length} chars)`,
      );
    }

    host?.logger.debug(
      `[history-compression] Success with model "${entry.modelId}"` +
        ` (instance="${entry.providerInstanceId ?? 'default'}")` +
        ` — ${compactionResult.length} chars.`,
    );
    return compactionResult;
  } finally {
    if (timeout) clearTimeout(timeout);
    if (abortGraceTimeout) clearTimeout(abortGraceTimeout);
  }
};

/**
 * Logs why a single compression attempt failed. Only the last error is
 * rethrown, so without this the causes of earlier failures are lost.
 */
const logCompressionAttemptFailure = (
  entry: UtilityModelEntry,
  error: Error,
  host?: AgentHost,
): void => {
  host?.logger.warn(
    `[history-compression] Model "${entry.modelId}"` +
      ` (instance="${entry.providerInstanceId ?? 'default'}") failed: ` +
      error.message,
  );
};

export const generateSimpleCompressedHistory = async (
  messages: WideAgentMessage[],
  hostModels: HostModels,
  agentInstanceId: string,
  fallbackModelId?: string,
  fallbackProviderInstanceId?: string,
  host?: AgentHost,
): Promise<string> => {
  const compactConvertedChatHistory =
    convertAgentMessagesToCompactMessageHistoryString(messages, host);

  // Find the previous briefing length (if any) so we can inject a dynamic
  // budget hint into the user message.
  const previousBriefingChars =
    [...messages].reverse().find((m) => m.metadata?.compressedHistory)?.metadata
      ?.compressedHistory?.length ?? 0;

  let lastError: Error | undefined;

  // Use user-configured utility models when available.
  // - undefined: not configured → use built-in defaults
  // - []: explicitly cleared → use main chat model as fallback
  // - [...items]: user-configured list
  const configuredEntries = hostModels.getUtilityModelEntries?.(
    'context-compression',
  );
  const configuredModels = hostModels.getUtilityModelIds?.(
    'context-compression',
  );

  // Build a unified list of entries (with thinking overrides) from
  // whichever method the host implements.
  const fallbackEntry: UtilityModelEntry | null = fallbackModelId
    ? {
        modelId: fallbackModelId,
        ...(fallbackProviderInstanceId
          ? { providerInstanceId: fallbackProviderInstanceId }
          : {}),
      }
    : null;

  let entries: UtilityModelEntry[];
  if (configuredEntries !== undefined) {
    entries =
      configuredEntries.length > 0
        ? configuredEntries
        : fallbackEntry
          ? [fallbackEntry]
          : (HISTORY_COMPRESSION_MODELS as readonly string[]).map((id) => ({
              modelId: id,
            }));
  } else if (configuredModels !== undefined) {
    entries =
      configuredModels.length > 0
        ? configuredModels.map((id) => ({ modelId: id }))
        : fallbackEntry
          ? [fallbackEntry]
          : (HISTORY_COMPRESSION_MODELS as readonly string[]).map((id) => ({
              modelId: id,
            }));
  } else {
    entries = (HISTORY_COMPRESSION_MODELS as readonly string[]).map((id) => ({
      modelId: id,
    }));
  }

  // Append the active preset's model list (main model + fallbacks) so
  // the main chat models serve as ordered fallbacks after all utility
  // models are exhausted. Dedup by (modelId, providerInstanceId) in the
  // loop below prevents double-attempts of models that appear in both
  // lists.
  const presetModels = hostModels.getActivePresetModels?.();
  if (presetModels && presetModels.length > 0) {
    entries = [...entries, ...presetModels];
  }

  const attemptedKeys = new Set<string>();

  for (const entry of entries) {
    if (hostModels.supportsUtilityCalls?.(entry) === false) continue;
    // Skip models that are no longer available (deleted provider, etc.)
    // Pass `providerInstanceId` so discovered models (which only exist
    // on a specific instance) are not falsely rejected.
    if (!hostModels.has(entry.modelId, entry.providerInstanceId)) continue;
    // Deduplicate by (modelId, providerInstanceId) so the active
    // fallback remains available even if a failed entry shared the
    // same model ID on a different instance.
    const key = `${entry.modelId}::${entry.providerInstanceId ?? ''}`;
    if (attemptedKeys.has(key)) continue;
    attemptedKeys.add(key);
    try {
      return await tryCompressWithModel(
        entry,
        hostModels,
        agentInstanceId,
        compactConvertedChatHistory,
        previousBriefingChars,
        host,
      );
    } catch (e) {
      lastError = e as Error;
      logCompressionAttemptFailure(entry, lastError, host);
      if (lastError instanceof HistoryCompressionUnsettledTimeoutError) {
        throw lastError;
      }
      // Continue to the next fallback model
    }
  }

  // Last resort: try the active chat model if it wasn't already
  // attempted (e.g. when no preset models were available).
  const fallbackKey = `${fallbackModelId}::${fallbackProviderInstanceId ?? ''}`;
  if (
    fallbackModelId &&
    !attemptedKeys.has(fallbackKey) &&
    hostModels.supportsUtilityCalls?.(
      fallbackEntry ?? { modelId: fallbackModelId },
    ) !== false
  ) {
    host?.logger.warn(
      `History compression: all preferred models failed, falling back to active model: ${fallbackModelId}`,
    );
    try {
      return await tryCompressWithModel(
        fallbackEntry ?? { modelId: fallbackModelId },
        hostModels,
        agentInstanceId,
        compactConvertedChatHistory,
        previousBriefingChars,
        host,
      );
    } catch (e) {
      lastError = e as Error;
      logCompressionAttemptFailure(
        fallbackEntry ?? { modelId: fallbackModelId },
        lastError,
        host,
      );
      if (lastError instanceof HistoryCompressionUnsettledTimeoutError) {
        throw lastError;
      }
    }
  }

  // All models failed — rethrow the last error so the caller can handle it
  throw lastError ?? new Error('All history compression models failed');
};
