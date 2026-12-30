import { LuX } from "react-icons/lu";
import type { SubagentSummary } from "../../shared/protocol";
import type { BackendClient } from "../lib/client";
import { useSubagentTranscript } from "../lib/hooks";
import { IconButton } from "./Button";
import { ErrorMessage } from "./ErrorMessage";
import { SidePanel } from "./SidePanel";
import { Spinner } from "./Spinner";
import { StatusDot } from "./StatusDot";
import styles from "./SubagentPanel.module.css";
import { Transcript, type AttachmentUrl, type ImageUrl } from "./Transcript";

interface SubagentPanelProps {
  client: BackendClient;
  chatId: string;
  subagent: SubagentSummary;
  /** It's over the conversation rather than next to it. */
  covers: boolean;
  imageUrl: ImageUrl;
  attachmentUrl: AttachmentUrl;
  onClose: () => void;
}

/** The subagent's transcript is read-only: views never open from it. */
const noOpenView = () => {};

/** The side panel showing one subagent's transcript, live. */
export function SubagentPanel({
  client,
  chatId,
  subagent,
  covers,
  imageUrl,
  attachmentUrl,
  onClose,
}: SubagentPanelProps) {
  const transcript = useSubagentTranscript(client, chatId, subagent.id);
  const running = subagent.status === "running";
  const loaded = transcript.loaded;
  return (
    <SidePanel
      covers={covers}
      title={
        <>
          <StatusDot running={running} /> {subagent.name}
        </>
      }
      actions={
        <IconButton aria-label="Close agent" onClick={onClose}>
          <LuX size={16} aria-hidden />
        </IconButton>
      }
    >
      {!loaded ? (
        <div className={styles.note}>
          <Spinner />
        </div>
      ) : transcript.messages.length === 0 && !running ? (
        <div className={styles.note}>This agent's transcript wasn't saved.</div>
      ) : (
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
      )}
    </SidePanel>
  );
}
