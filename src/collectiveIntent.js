const NEGATED_COLLECTIVE = /(?:不用|不必|不要|无需|别).{0,6}(?:回复|回答|响应)|(?:no need|don't|do not)\s+(?:to\s+)?(?:reply|respond)/iu;
const INDIRECT_COLLECTIVE = /(?:告诉|通知|转达给|问一下)(?:大家|所有人|各位)|(?:tell|notify|ask)\s+(?:everyone|everybody|all of them)/iu;
const CHINESE_GROUP = /(?:大家|所有人|所有\s*agent|全部\s*agent|你们每个人|请各位|各位\s*agent)/iu;
const CHINESE_SEPARATE_RESPONSE = /(?:分别|各自|每个人|都|逐一|一人一句).{0,16}(?:介绍|说说|回答|回复|汇报|评审|给出|提供|讨论|发言|总结|意见|方案|进度)|(?:介绍|说说|回答|回复|汇报|评审|给出|提供|讨论|发言|总结).{0,10}(?:自己|各自|一下|方案|意见|进度)/iu;
const ENGLISH_GROUP = /\b(?:everyone|everybody|all agents|each of you|all of you)\b/iu;
const ENGLISH_RESPONSE = /\b(?:please\s+)?(?:introduce|respond|reply|share|report|review|discuss|provide|give|summari[sz]e)\b/iu;

export function detectCollectiveIntent(content) {
  const text = String(content || "").trim();
  if (!text || NEGATED_COLLECTIVE.test(text) || INDIRECT_COLLECTIVE.test(text)) {
    return { collective: false, reason: "not_collective" };
  }
  if ((CHINESE_GROUP.test(text) && CHINESE_SEPARATE_RESPONSE.test(text))
    || (ENGLISH_GROUP.test(text) && ENGLISH_RESPONSE.test(text))) {
    return { collective: true, reason: "collective_request" };
  }
  return { collective: false, reason: "not_collective" };
}
