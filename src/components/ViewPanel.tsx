import { isTauri } from "@tauri-apps/api/core";
import { Component, type ReactNode, Suspense } from "react";
import type { ViewMessage } from "../../shared/protocol";
import { VIEWERS } from "../lib/viewers";
import { LinkButton } from "./Button";
import { ErrorMessage } from "./ErrorMessage";
import { SidePanel } from "./SidePanel";
import { Spinner } from "./Spinner";
import styles from "./ViewPanel.module.css";

interface ViewPanelProps {
  /** What's in the panel. Undefined while Pi hasn't shown anything. */
  view: ViewMessage | undefined;
  /** Where to fetch the view's file. */
  fileUrl: string | undefined;
  /** It's over the conversation rather than next to it. */
  covers: boolean;
  /** Set when the view isn't the last one. */
  onShowLatest?: () => void;
}

/** The panel next to a chat, with what Pi shows there. */
export function ViewPanel({
  view,
  fileUrl,
  covers,
  onShowLatest,
}: ViewPanelProps) {
  const show = view && fileUrl;
  return (
    <SidePanel
      covers={covers}
      title={show ? view.title : undefined}
      actions={
        show && onShowLatest ? (
          <LinkButton onClick={onShowLatest}>Show latest</LinkButton>
        ) : undefined
      }
    >
      {show ? (
        <div className={styles.view}>
          <ViewerBoundary view={view} fileUrl={fileUrl}>
            <Suspense
              fallback={
                <div className={styles.note}>
                  <Spinner />
                </div>
              }
            >
              <Viewer view={view} fileUrl={fileUrl} />
            </Suspense>
          </ViewerBoundary>
        </div>
      ) : (
        <div className={styles.note}>Nothing to show yet.</div>
      )}
    </SidePanel>
  );
}

function Viewer({ view, fileUrl }: { view: ViewMessage; fileUrl: string }) {
  const KindViewer = VIEWERS[view.kind];
  if (KindViewer) return <KindViewer view={view} fileUrl={fileUrl} />;
  return (
    <div className={styles.note}>
      This version of clnk can't show this.
      <DownloadLink view={view} fileUrl={fileUrl} />
    </div>
  );
}

function DownloadLink({
  view,
  fileUrl,
}: {
  view: ViewMessage;
  fileUrl: string;
}) {
  return (
    <a
      href={fileUrl}
      download={view.file.name}
      // The apps' webviews don't download files. Links with a target open in the browser instead.
      target={isTauri() ? "_blank" : undefined}
    >
      Download {view.file.name}
    </a>
  );
}

interface ViewerBoundaryProps {
  view: ViewMessage;
  fileUrl: string;
  children: ReactNode;
}

interface ViewerBoundaryState {
  /** The view it last rendered. */
  viewId: string;
  error: Error | null;
}

/** Keeps the chat going when a viewer fails, or can't be loaded. Another view gets another try. */
class ViewerBoundary extends Component<
  ViewerBoundaryProps,
  ViewerBoundaryState
> {
  state: ViewerBoundaryState = { viewId: this.props.view.id, error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(
    { view }: ViewerBoundaryProps,
    { viewId }: ViewerBoundaryState,
  ): ViewerBoundaryState | null {
    return view.id === viewId ? null : { viewId: view.id, error: null };
  }

  render() {
    const { view, fileUrl, children } = this.props;
    const { error } = this.state;
    if (!error) return children;
    return (
      <div className={styles.note}>
        <ErrorMessage>Couldn't show this: {error.message}</ErrorMessage>
        <DownloadLink view={view} fileUrl={fileUrl} />
      </div>
    );
  }
}
