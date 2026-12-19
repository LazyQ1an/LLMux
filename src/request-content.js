const inputLimit = 8192;
const outputLimit = 12288;
const reasoningLimit = 8192;

function messageText(content) {
  if (typeof content === 'string') return content.slice(-inputLimit);
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const part of content) {
    if (['text', 'input_text'].includes(part?.type) && typeof part.text === 'string') {
      text = (text + '\n' + part.text.slice(-inputLimit)).slice(-inputLimit);
    }
  }
  return text;
}

export function userText(body) {
  const items = body.messages ?? body.input;
  if (typeof items === 'string') return items.slice(-inputLimit);
  if (!Array.isArray(items)) return '';
  let text = '';
  let count = 0;
  for (let i = items.length - 1; i >= 0 && count < 8 && text.length < inputLimit; i--) {
    if (items[i]?.role !== 'user') continue;
    const message = messageText(items[i].content);
    if (message) {
      text = (message + (text ? '\n\n' + text : '')).slice(-inputLimit);
      count++;
    }
  }
  return text;
}

export function outputCapture() {
  let answer = '';
  let reasoning = '';
  const append = (current, value, limit) => typeof value === 'string' && current.length < limit
    ? current + value.slice(0, limit - current.length) : current;
  const addAnswer = text => { answer = append(answer, text, outputLimit); };
  const addReasoning = text => { reasoning = append(reasoning, text, reasoningLimit); };
  function collect(data) {
    const message = data?.choices?.[0]?.message;
    addAnswer(message?.content);
    addReasoning(message?.reasoning_content ?? message?.reasoning);
    if (!Array.isArray(data?.output)) return;
    for (const item of data.output) {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) if (part?.type === 'output_text') addAnswer(part.text);
      }
      if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
        for (const part of item.summary) if (part?.type === 'summary_text') addReasoning(part.text);
      }
      if (item?.type === 'reasoning' && Array.isArray(item.content)) {
        for (const part of item.content) if (part?.type === 'reasoning_text') addReasoning(part.text);
      }
    }
  }
  return {
    event(chunk) {
      if (['response.completed', 'response.incomplete'].includes(chunk?.type)) {
        const priorAnswer = answer;
        const priorReasoning = reasoning;
        answer = reasoning = '';
        collect(chunk.response);
        answer ||= priorAnswer;
        reasoning ||= priorReasoning;
        return;
      }
      const delta = chunk?.choices?.[0]?.delta;
      addAnswer(delta?.content);
      addReasoning(delta?.reasoning_content ?? delta?.reasoning);
      if (chunk?.type === 'response.output_text.delta') addAnswer(chunk.delta);
      if (['response.reasoning_summary_text.delta', 'response.reasoning_text.delta'].includes(chunk?.type)) addReasoning(chunk.delta);
    },
    collect,
    value: () => ({ answer, reasoning }),
  };
}
