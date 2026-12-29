import { type RefObject, useRef, useState } from "react";
import type { ModelRef, ModelsResponse } from "../../shared/protocol";
import type { BackendClient } from "../lib/client";
import { type Models, navigate, type Route } from "../lib/hooks";
import { modelKey } from "../lib/models";
import { ChatBackground } from "./ChatBackground";
import { Composer } from "./Composer";
import { ErrorMessage } from "./ErrorMessage";
import { Header } from "./Header";
import { ModelSelect } from "./ModelSelect";
import styles from "./NewChat.module.css";

const LAST_MODEL_KEY = "clnk.lastModel";

const GREETINGS = [
  "Hey there, %s!",
  "¡Hola %s!",
  "Howdy, %s!",
  "Hello, %s!",
  "Hiya, %s!",
  "Good to see you, %s!",
  "What's up, %s?",
  "Welcome back, %s!",
];

/** A random greeting for the new-chat screen, without the name if it isn't stored yet. */
function greeting(): string {
  const name = localStorage.getItem("clnk.userName");
  const template = GREETINGS[Math.floor(Math.random() * GREETINGS.length)];
  return name ? template.replace("%s", name) : template.replace(/,? %s/, "");
}

export function NewChat({
  client,
  models,
  onMenu,
}: {
  client: BackendClient;
  models: Models;
  onMenu: () => void;
}) {
  const pageRef = useRef<HTMLDivElement>(null);
  const [greet] = useState(greeting);
  return (
    <div ref={pageRef} className={styles.page}>
      <Header title="New chat" onMenu={onMenu} />
      <ChatBackground>
        <div className={styles.center}>
          <h2>{greet}</h2>
          <NewChatComposer
            client={client}
            models={models}
            dropArea={pageRef}
            shareTarget={{ name: "new" }}
          />
        </div>
      </ChatBackground>
    </div>
  );
}

/** Starts a chat, in a project if given, and opens it. */
export function NewChatComposer({
  client,
  models,
  projectId,
  placeholder,
  dropArea,
  shareTarget,
}: {
  client: BackendClient;
  models: Models;
  projectId?: string;
  placeholder?: string;
  dropArea?: RefObject<HTMLElement | null>;
  shareTarget?: Route;
}) {
  const [picked, setPicked] = useState<ModelRef | null>(null);
  const available = models.models?.models ?? [];
  const model = picked ?? initialModel(models.models);

  async function start(message: string, files: File[]) {
    if (!model) throw new Error("Pick a model first");
    const { chat } = await client.createChat(
      { model, message, projectId },
      files,
    );
    localStorage.setItem(LAST_MODEL_KEY, modelKey(model));
    navigate({ name: "chat", chatId: chat.id });
  }

  return (
    <>
      {models.error && !models.models && (
        <ErrorMessage variant="banner">
          Couldn't load models: {models.error}
        </ErrorMessage>
      )}
      {models.models && available.length === 0 && (
        <ErrorMessage variant="banner">
          No models are available. Configure a provider for Pi on the backend
          machine.
        </ErrorMessage>
      )}
      <Composer
        blockedReason={model ? undefined : "Pick a model to start"}
        placeholder={placeholder}
        autoFocus
        seesImages={
          model
            ? available.find((m) => modelKey(m) === modelKey(model))?.images
            : undefined
        }
        onSend={start}
        dropArea={dropArea}
        shareTarget={shareTarget}
      >
        {available.length > 0 && (
          <ModelSelect
            models={available}
            value={model ?? undefined}
            onChange={setPicked}
          />
        )}
      </Composer>
    </>
  );
}

/** The model last used for a new chat, if it's still available, or else the backend's default. */
function initialModel(response: ModelsResponse | null): ModelRef | null {
  if (!response) return null;
  const last = localStorage.getItem(LAST_MODEL_KEY);
  const model =
    response.models.find((m) => modelKey(m) === last) ?? response.defaultModel;
  return model ? { provider: model.provider, id: model.id } : null;
}
