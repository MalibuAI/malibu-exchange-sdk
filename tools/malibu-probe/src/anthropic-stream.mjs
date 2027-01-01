const TOKEN_FIELDS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
const DELTA_FIELDS = { text_delta: ["text", "text"], input_json_delta: ["tool_use", "partial_json"] };

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Why a usage object is unusable, or null. Absent and null fields are fine here. */
export function usageProblem(usage) {
  for (const field of TOKEN_FIELDS) {
    const value = usage[field];
    if (value !== undefined && value !== null && !(Number.isSafeInteger(value) && value >= 0)) {
      return `usage.${field} is ${JSON.stringify(value)}, expected a non-negative integer`;
    }
  }
  return null;
}

/** Explains a failure that a longer reply might not have had, such as when a model thinks first. */
export function cutOffNote(stopReason) {
  return stopReason === "max_tokens" ? " (cut off by max_tokens)" : "";
}

/**
 * Read a streaming /v1/messages response and assemble the message, as an Anthropic SDK does.
 * Throws on anything that breaks the documented event flow:
 *   message_start, (content_block_start, content_block_delta*, content_block_stop)*,
 *   message_delta+, message_stop
 * Ping and unknown events are allowed anywhere, because clients must ignore them. Blocks may
 * overlap: clients assemble them by index, and some gateways close parallel tool calls together.
 */
export async function readAnthropicStream(events) {
  const content = [];
  const usage = {};
  let phase = "message_start";
  const open = new Map(); // index -> { block, json }
  let stopReason;
  let brokenJson = false;
  let deltas = 0;
  let firstDeltaAt;

  const expect = (condition, problem) => {
    if (!condition) throw new Error(problem);
  };
  const addUsage = (next, type) => {
    // SDKs write into the first usage object and read every later one.
    expect(isPlainObject(next), `${type} has no usage object`);
    const problem = usageProblem(next);
    expect(!problem, `${type} ${problem}`);
    // Counts are cumulative, so a later one replaces an earlier one.
    for (const field of TOKEN_FIELDS) if (typeof next[field] === "number") usage[field] = next[field];
  };

  const handlers = {
    message_start({ message }) {
      expect(phase === "message_start", "message_start appeared twice");
      expect(isPlainObject(message) && message.type === "message", "message_start has no message object");
      expect(message.role === "assistant", `message_start has role ${JSON.stringify(message.role)}`);
      expect(Array.isArray(message.content), "message_start has no content array");
      addUsage(message.usage, "message_start");
      phase = "content";
    },
    content_block_start({ index, content_block: block }) {
      expect(phase === "content", "content_block_start arrived after message_delta");
      expect(index === content.length, `content_block_start has index ${index}, expected ${content.length}`);
      expect(isPlainObject(block) && typeof block.type === "string", "content_block_start has no content_block type");
      const copy = { ...block };
      if (copy.type === "text") copy.text = typeof block.text === "string" ? block.text : "";
      if (copy.type === "tool_use") copy.input = {}; // the input arrives in input_json_delta events
      open.set(index, { block: copy, json: "" });
      content.push(copy);
    },
    content_block_delta({ index, delta }) {
      const current = open.get(index);
      expect(current, `content_block_delta for index ${index}, which is not open`);
      expect(isPlainObject(delta) && typeof delta.type === "string", "content_block_delta has no delta type");
      firstDeltaAt ??= performance.now();
      deltas += 1;
      if (!Object.hasOwn(DELTA_FIELDS, delta.type)) return;
      const [blockType, field] = DELTA_FIELDS[delta.type];
      expect(current.block.type === blockType, `${delta.type} arrived in a ${current.block.type} block`);
      expect(typeof delta[field] === "string", `${delta.type} has no ${field} string`);
      if (blockType === "text") current.block.text += delta.text;
      else current.json += delta.partial_json;
    },
    content_block_stop({ index }) {
      const current = open.get(index);
      expect(current, `content_block_stop for index ${index}, which is not open`);
      if (current.json) {
        try {
          current.block.input = JSON.parse(current.json);
        } catch {
          brokenJson = true; // reported at the end, when stop_reason can explain it
        }
      }
      open.delete(index);
    },
    message_delta({ delta, usage: next }) {
      expect(open.size === 0, `content block ${[...open.keys()].join(", ")} was not stopped before message_delta`);
      if (isPlainObject(delta) && typeof delta.stop_reason === "string") stopReason = delta.stop_reason;
      addUsage(next, "message_delta");
      phase = "message_delta";
    },
    message_stop() {
      expect(phase === "message_delta", "message_stop arrived without a message_delta");
      phase = "done";
    },
  };

  for await (const { event, data } of events) {
    // Some servers add the OpenAI end marker. It has no event name, so Anthropic SDKs skip it.
    if (data.trim() === "[DONE]" && event === undefined) continue;
    if (event === "ping") continue;
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new Error(`${event ?? "unnamed"} event is not valid JSON`);
    }
    const type = isPlainObject(parsed) ? parsed.type : undefined;
    if (event === "error" || type === "error" || (type === undefined && parsed?.error)) {
      const error = parsed?.error;
      throw new Error(`stream error ${error?.type ?? "unknown"}: ${error?.message ?? JSON.stringify(parsed)}`);
    }
    // SDKs dispatch on the event name, so a missing or different name loses the event.
    expect(
      event === type || !(Object.hasOwn(handlers, type) || Object.hasOwn(handlers, event)),
      `SSE event name ${JSON.stringify(event)} does not match data type ${JSON.stringify(type)}`,
    );
    if (!Object.hasOwn(handlers, type)) continue;
    expect(phase !== "done", `${type} arrived after message_stop`);
    expect(phase !== "message_start" || type === "message_start", `${type} arrived before message_start`);
    handlers[type](parsed);
  }

  expect(phase !== "message_start", "no message_start event received");
  expect(phase === "done", "stream ended without message_stop");
  expect(stopReason !== undefined, "message_delta has no stop_reason");
  expect(usage.input_tokens !== undefined && usage.output_tokens !== undefined, "usage is missing input_tokens or output_tokens");
  expect(!brokenJson, `input_json_delta parts do not join into valid JSON${cutOffNote(stopReason)}`);
  expect(deltas > 0, `no content_block_delta events received${cutOffNote(stopReason)}`);
  return { content, usage, stopReason, deltas, firstDeltaAt };
}
