import { useEffect, useRef, useState } from "react";
import {
  Box3,
  Color,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  GridHelper,
  Group,
  HemisphereLight,
  LineBasicMaterial,
  LineSegments,
  MOUSE,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  Scene,
  Sphere,
  Vector3,
  WebGLRenderer,
  type BufferGeometry,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { onSettingsChange } from "../lib/settings";
import { parseStl } from "../lib/stl";
import type { ViewerProps } from "../lib/viewers";
import { Button } from "./Button";
import { Spinner } from "./Spinner";
import styles from "./ModelViewer.module.css";

type ModelView = "fit" | "top" | "bottom" | "front" | "back" | "left" | "right";

const VIEW_DIRECTIONS: Record<ModelView, readonly [number, number, number]> = {
  fit: [1, -1.2, 0.9],
  // OrbitControls can't look straight along its up axis.
  top: [0, -0.0001, 1],
  bottom: [0, -0.0001, -1],
  front: [0, -1, 0],
  back: [0, 1, 0],
  left: [-1, 0, 0],
  right: [1, 0, 0],
};

const MENU: readonly [ModelView, string][] = [
  ["fit", "Fit"],
  ["top", "Top"],
  ["bottom", "Bottom"],
  ["front", "Front"],
  ["back", "Back"],
  ["left", "Left"],
  ["right", "Right"],
];

const CREASE_DEGREES = 25;
/** Finding creases takes seconds on more, such as a sculpture's scan. */
const MAX_CREASED_TRIANGLES = 300_000;
const FIT_MARGIN = 1.15;
/** How many times larger or smaller a new model gets before the view is fitted to it again. */
const REFIT_GROWTH = 3;
const MODEL_COLOR = 0x9aa7b5;

interface Colors {
  background: string;
  border: string;
}

/** The app's colours are CSS variables on the root element, which a canvas doesn't pick up by itself. */
function readColors(): Colors {
  const style = getComputedStyle(document.documentElement);
  return {
    background: style.getPropertyValue("--bg").trim() || "#000000",
    border: style.getPropertyValue("--border").trim() || "#888888",
  };
}

/** Draws a model with an orthographic camera, Z up, and keeps the view between models unless it changed size. */
class ModelScene {
  private readonly renderer = new WebGLRenderer({ antialias: true });
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera();
  private readonly controls: OrbitControls;
  private readonly drawn = new Group();
  private readonly bounds = new Box3();
  private readonly sphere = new Sphere(new Vector3(), 1);
  private readonly observer: ResizeObserver;
  private readonly onMiddleDown = (event: MouseEvent) => {
    // Windows otherwise starts scrolling whatever around the frame can.
    if (event.button === 1) event.preventDefault();
  };
  private fittedRadius = 1;
  private hasModel = false;
  private colors: Colors | null = null;
  private grid: GridHelper | null = null;
  private edges: LineSegments | null = null;
  private frameRequested = false;

  constructor(private readonly container: HTMLElement) {
    const canvas = this.renderer.domElement;
    container.append(canvas);
    this.camera.up.set(0, 0, 1);
    const headlight = new DirectionalLight(0xffffff, 1.6);
    headlight.position.set(0.4, 0.6, 1);
    this.camera.add(headlight, headlight.target);
    headlight.target.position.set(0, 0, -1);
    this.scene.add(
      this.camera,
      new HemisphereLight(0xffffff, 0x777788, 1.7),
      this.drawn,
    );
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.zoomToCursor = true;
    this.controls.mouseButtons.MIDDLE = MOUSE.PAN;
    canvas.addEventListener("mousedown", this.onMiddleDown);
    // Phones drop the context of an app in the background, which leaves the canvas blank until it's drawn again.
    canvas.addEventListener("webglcontextrestored", this.requestFrame);
    this.controls.addEventListener("change", this.requestFrame);
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(container);
  }

  setColors(colors: Colors): void {
    this.colors = colors;
    this.scene.background = new Color(colors.background);
    if (this.grid) this.grid.material.color.set(colors.border);
    if (this.edges)
      (this.edges.material as LineBasicMaterial).color.copy(
        new Color(colors.background).lerp(new Color(0x000000), 0.5),
      );
    this.requestFrame();
  }

  setModel(geometry: BufferGeometry): void {
    const first = !this.hasModel;
    this.hasModel = true;
    geometry.computeBoundingBox();
    this.bounds.copy(geometry.boundingBox!);
    geometry.computeBoundingSphere();
    this.sphere.copy(geometry.boundingSphere!);
    this.draw(geometry);
    const growth = this.sphere.radius / this.fittedRadius;
    if (first || growth > REFIT_GROWTH || growth < 1 / REFIT_GROWTH)
      this.look("fit");
  }

  look(view: ModelView): void {
    const { center, radius } = this.sphere;
    this.fittedRadius = radius;
    const distance = radius * 10;
    this.camera.position
      .set(...VIEW_DIRECTIONS[view])
      .normalize()
      .multiplyScalar(distance)
      .add(center);
    this.camera.near = 0;
    this.camera.far = distance * 2;
    this.camera.zoom = 1;
    this.controls.target.copy(center);
    this.resize();
    this.controls.update();
  }

  dispose(): void {
    this.observer.disconnect();
    this.controls.removeEventListener("change", this.requestFrame);
    this.controls.dispose();
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("mousedown", this.onMiddleDown);
    canvas.removeEventListener("webglcontextrestored", this.requestFrame);
    disposeChildren(this.drawn);
    this.renderer.dispose();
    // Frees the WebGL context at once: browsers only allow a few at a time.
    this.renderer.forceContextLoss();
    canvas.remove();
  }

  private draw(geometry: BufferGeometry): void {
    disposeChildren(this.drawn);
    this.grid = null;
    this.edges = null;
    this.drawn.add(
      new Mesh(
        geometry,
        new MeshStandardMaterial({
          color: MODEL_COLOR,
          roughness: 0.75,
          metalness: 0.05,
          side: DoubleSide,
          // Leaves the edges drawn on the surface in front of it.
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        }),
      ),
    );
    if (geometry.getAttribute("position").count / 3 <= MAX_CREASED_TRIANGLES) {
      const color = new Color(this.colors?.background ?? "#000000").lerp(
        new Color(0x000000),
        0.5,
      );
      this.edges = new LineSegments(
        new EdgesGeometry(geometry, CREASE_DEGREES),
        new LineBasicMaterial({ color }),
      );
      this.drawn.add(this.edges);
    }
    this.grid = this.makeGrid();
    this.drawn.add(this.grid);
    this.requestFrame();
  }

  private makeGrid(): GridHelper {
    const { center, radius } = this.sphere;
    const step = 10 ** Math.floor(Math.log10(Math.max(radius, 0.1)));
    const cells = 2 * Math.ceil((radius * 1.5) / step);
    const color = this.colors?.border ?? "#888888";
    const grid = new GridHelper(cells * step, cells, color, color);
    grid.rotateX(Math.PI / 2);
    grid.position.set(center.x, center.y, this.bounds.min.z - radius * 0.001);
    // The colour lives in the material, not the vertex colours, so setColors can change it.
    grid.material.vertexColors = false;
    grid.material.color.set(color);
    grid.material.transparent = true;
    grid.material.opacity = 0.5;
    return grid;
  }

  private readonly resize = (): void => {
    const { clientWidth: width, clientHeight: height } = this.container;
    if (width === 0 || height === 0) return;
    const reach = this.fittedRadius * FIT_MARGIN;
    const scale = reach / Math.min(width, height);
    this.camera.left = -scale * width;
    this.camera.right = scale * width;
    this.camera.top = scale * height;
    this.camera.bottom = -scale * height;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(width, height);
    this.requestFrame();
  };

  private readonly requestFrame = (): void => {
    if (this.frameRequested) return;
    this.frameRequested = true;
    requestAnimationFrame(() => {
      this.frameRequested = false;
      this.renderer.render(this.scene, this.camera);
    });
  };
}

function disposeChildren(group: Group): void {
  for (const child of [...group.children]) {
    group.remove(child);
    if (child instanceof Mesh || child instanceof LineSegments) {
      // instanceof narrows generic classes to `any` members, so annotate instead.
      const drawable: Mesh | LineSegments = child;
      drawable.geometry.dispose();
      const { material } = drawable;
      if (Array.isArray(material)) material.forEach((each) => each.dispose());
      else material.dispose();
    }
  }
}

function describeModel(geometry: BufferGeometry): string {
  const size = geometry.boundingBox!.getSize(new Vector3());
  const triangles = geometry.getAttribute("position").count / 3;
  const mm = (value: number) => String(Math.round(value * 100) / 100);
  return `${mm(size.x)} × ${mm(size.y)} × ${mm(size.z)} mm · ${triangles.toLocaleString()} triangles`;
}

/** Shows the STL file of a view, and keeps the view between versions of it. */
export function ModelViewer({ view, fileUrl }: ViewerProps) {
  const stage = useRef<HTMLDivElement>(null);
  const scene = useRef<ModelScene | null>(null);
  const [failed, setFailed] = useState<{ id: string; error: Error } | null>(
    null,
  );
  const [description, setDescription] = useState<string | null>(null);
  const [drawn, setDrawn] = useState(false);

  // The scene lives as long as the component, so a new version of the model keeps the view.
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const model = new ModelScene(element);
    scene.current = model;
    model.setColors(readColors());
    return () => {
      scene.current = null;
      model.dispose();
    };
  }, []);

  // The canvas doesn't pick up changes to the app's CSS variables by itself.
  useEffect(() => {
    const systemDark = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => scene.current?.setColors(readColors());
    const stop = onSettingsChange(apply);
    systemDark.addEventListener("change", apply);
    return () => {
      stop();
      systemDark.removeEventListener("change", apply);
    };
  }, []);

  // Each version of the model is a new file. A slow download of an older one mustn't replace a newer one.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(fileUrl);
        if (!response.ok)
          throw new Error(
            `The file couldn't be downloaded (HTTP ${response.status}).`,
          );
        const geometry = parseStl(await response.arrayBuffer());
        if (cancelled) return geometry.dispose();
        scene.current?.setModel(geometry);
        setDescription(describeModel(geometry));
        setDrawn(true);
      } catch (cause) {
        if (!cancelled)
          setFailed({
            id: view.id,
            error: cause instanceof Error ? cause : new Error(String(cause)),
          });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [view.id, fileUrl]);

  // Thrown rather than shown, so the panel's error boundary catches it and offers the download.
  if (failed && failed.id === view.id) throw failed.error;

  return (
    <div className={styles.viewer}>
      <div className={styles.toolbar}>
        <span className={styles.description}>
          {description ?? view.file.name}
        </span>
        <ViewMenu
          disabled={!drawn}
          onPick={(pick) => scene.current?.look(pick)}
        />
      </div>
      <div className={styles.stage} ref={stage}>
        {!drawn && (
          <div className={styles.loading}>
            <Spinner />
          </div>
        )}
      </div>
    </div>
  );
}

function ViewMenu({
  disabled,
  onPick,
}: {
  disabled: boolean;
  onPick: (view: ModelView) => void;
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return (
    <div className={styles.menu} ref={menu}>
      {/* Button takes no className or style, so the wrapper is what makes it taller on touch screens. */}
      <div className={styles.viewButton}>
        <Button
          variant="secondary"
          disabled={disabled}
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={() => setOpen(!open)}
        >
          View
        </Button>
      </div>
      {open && (
        <div className={styles.menuItems} role="menu">
          {MENU.map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="menuitem"
              className={styles.menuItem}
              onClick={() => {
                onPick(value);
                setOpen(false);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
