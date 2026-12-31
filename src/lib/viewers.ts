import { lazy, type ComponentType } from "react";
import type { ViewMessage } from "../../shared/protocol";

export interface ViewerProps {
  /**
   * What to show. A viewer stays mounted from one version of a file to the next, so it can keep, e.g., where
   * the user looks from. It also stays mounted for a while when another tab is in front of it.
   */
  view: ViewMessage;
  /** Where to fetch the view's file. */
  fileUrl: string;
}

/**
 * What draws each kind of view in the side panel, which it fills. The kinds are those of VIEW_KINDS in
 * server/views.ts. Load the big ones when they're needed, with React's `lazy`.
 */
export const VIEWERS: Partial<Record<string, ComponentType<ViewerProps>>> = {
  // three.js is large, so it's only loaded when a model is shown.
  model: lazy(() =>
    import("../components/ModelViewer").then((m) => ({
      default: m.ModelViewer,
    })),
  ),
};
