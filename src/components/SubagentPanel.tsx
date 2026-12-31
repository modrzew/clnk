import type { SubagentSummary } from "../../shared/protocol";
import type { BackendClient } from "../lib/client";
import { useSubagentTranscript } from "../lib/hooks";
import { ErrorMessage } from "./ErrorMessage";
import { Spinner } from "./Spinner";
import styles from "./SubagentPanel.module.css";
import { Transcript, type AttachmentUrl, type ImageUrl } from "./Transcript";

interface SubagentPanelProps {
  client: BackendClient;
  chatId: string;
  subagent: SubagentSummary;
  imageUrl: ImageUrl;
  attachmentUrl: AttachmentUrl;
}

/** The subagent's transcript is read-only: views never open from it. */
const noOpenView = () => {};

/** A tab of the side panel with one subagent's transcript, live. */
export function SubagentPanel({
  client,
  chatId,
  subagent,
  imageUrl,
  attachmentUrl,
}: SubagentPanelProps) {
  const transcript = useSubagentTranscript(client, chatId, subagent.id);
  const running = subagent.status === "running";
  if (!transcript.loaded)
    return (
      <div className={styles.note}>
        <Spinner />
      </div>
    );
  if (transcript.messages.length === 0 && !running)
    return (
      <div className={styles.note}>This agent's transcript wasn't saved.</div>
    );
  return (
    <div className={styles.body}>
      <Transcript
        transcript={transcript}
        running={running}
        attachmentUrl={attachmentUrl}
        imageUrl={imageUrl}
        shownView={undefined}
        onOpenView={noOpenView}
      />
      {subagent.error && (
        <ErrorMessage variant="banner">{subagent.error}</ErrorMessage>
      )}
    </div>
  );
}
