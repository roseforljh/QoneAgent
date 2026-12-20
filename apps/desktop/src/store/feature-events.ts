import type { RuntimeEvent } from "@qone/protocol";
import { dispatchScheduleError, dispatchScheduleList } from "../lib/schedule-state";
import { useElicitationStore } from "../lib/elicitation-state";
import { handleTruncateEvent, resetTruncateRequests } from "../lib/user-message-edit";
import {
  dispatchAntigravityError,
  dispatchAntigravityProgress,
  dispatchAntigravityQuota,
  dispatchAntigravityStatus,
  resetAntigravityRequests,
} from "../lib/antigravity";
import {
  dispatchLocalLlmError,
  dispatchLocalLlmStatus,
  resetLocalLlmRequests,
} from "../lib/local-llm";
import {
  dispatchVoiceError,
  dispatchVoiceProgress,
  dispatchVoiceStage,
  dispatchVoiceStatus,
  dispatchVoiceTranscribed,
  resetVoiceRequests,
} from "../lib/voice-state";

/** Runtime events owned by feature stores outside the main agent store. Returns true when consumed. */
export function handleFeatureEvent(message: RuntimeEvent): boolean {
  if (handleTruncateEvent(message)) return true;
  switch (message.type) {
    case "schedule.list": dispatchScheduleList(message); return true;
    case "mcp.elicitations": useElicitationStore.setState({ requests: message.requests }); return true;
    case "antigravity.status": dispatchAntigravityStatus(message); return true;
    case "antigravity.progress": dispatchAntigravityProgress(message.progress); return true;
    case "antigravity.quota": dispatchAntigravityQuota(message); return true;
    case "localLlm.status": dispatchLocalLlmStatus(message); return true;
    case "voice.status": dispatchVoiceStatus(message); return true;
    case "voice.progress": dispatchVoiceProgress(message.progress); return true;
    case "voice.transcribed": dispatchVoiceTranscribed(message); return true;
    case "voice.transcribe.stage": dispatchVoiceStage(message); return true;
    case "error": return dispatchScheduleError(message.requestId, message.message) || dispatchAntigravityError(message.requestId, message.message) || dispatchLocalLlmError(message.requestId, message.message) || dispatchVoiceError(message.requestId, message.message);
    default: return false;
  }
}

export function resetFeatureRequests() {
  resetTruncateRequests();
  resetAntigravityRequests();
  resetLocalLlmRequests();
  resetVoiceRequests();
}
