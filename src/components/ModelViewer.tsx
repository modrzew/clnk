import { useEffect, useRef, useState } from "react";
import {
  AlwaysStencilFunc,
  BackSide,
  Box3,
  Color,
  DecrementWrapStencilOp,
  DirectionalLight,
  DoubleSide,
  EdgesGeometry,
  FrontSide,
  GridHelper,
  Group,
  HemisphereLight,
  IncrementWrapStencilOp,
  LineBasicMaterial,
  LineSegments,
  MOUSE,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  NotEqualStencilFunc,
  OrthographicCamera,
  Plane,
  PlaneGeometry,
  Raycaster,
  ReplaceStencilOp,
  Scene,
  type Side,
  Sphere,
  type StencilOp,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { parseModel, type ModelPart } from "../lib/model";
import { onSettingsChange } from "../lib/settings";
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

/** The axis a section plane is perpendicular to; the half behind it is cut away. */
type Section = "x" | "y" | "z";

const SECTION_MENU: readonly [Section | "off", string][] = [
  ["off", "Off"],
  ["x", "Cut across X"],
  ["y", "Cut across Y"],
  ["z", "Cut across Z"],
];

const SECTION_AXES: Record<Section, readonly [number, number, number]> = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

const CREASE_DEGREES = 25;
/** Finding creases takes seconds on more, such as a sculpture's scan. */
const MAX_CREASED_TRIANGLES = 300_000;
const FIT_MARGIN = 1.15;
/** How many times larger or smaller a new model gets before the view is fitted to it again. */
const REFIT_GROWTH = 3;
/** What each part of a model gets in turn, so its pieces read as separate things. */
const PART_COLORS = [
  0x4f83c4, 0xd08a3c, 0x59a06a, 0xc25c5c, 0x8a6bc4, 0x3fa0a0, 0xbda23e,
  0xa8688f,
];
/** How much a part under the pointer glows, in its own colour. */
const HIGHLIGHT = 0.45;

interface Part {
  mesh: Mesh;
  edges: LineSegments | null;
  material: MeshStandardMaterial;
  /** The passes that fill in what a section plane cuts through this part. */
  cut: Cut;
}

/** Counting a part's faces into the stencil buffer, and the cross-section they mark out. */
interface Cut {
  back: Mesh;
  front: Mesh;
  cap: Mesh;
}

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

/**
 * The crease lines, in whatever stands out against the canvas: black on a light scheme, white on a
 * dark one. Read off the background rather than the scheme, as not every webview reports `color-scheme`.
 */
function contourColor(background: string): number {
  const value = parseInt(background.slice(1), 16);
  if (!Number.isFinite(value)) return 0x000000;
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128 ? 0xffffff : 0x000000;
}

/** Draws a model with an orthographic camera, Z up, and keeps the view between models unless it changed size. */
class ModelScene {
  private readonly renderer = new WebGLRenderer({
    antialias: true,
    stencil: true,
  });
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera();
  private readonly controls: OrbitControls;
  private readonly drawn = new Group();
  private readonly bounds = new Box3();
  private readonly sphere = new Sphere(new Vector3(), 1);
  private readonly observer: ResizeObserver;
  private readonly ray = new Raycaster();
  private readonly pointer = new Vector2();
  private readonly onMiddleDown = (event: MouseEvent) => {
    // Windows otherwise starts scrolling whatever around the frame can.
    if (event.button === 1) event.preventDefault();
  };
  private fittedRadius = 1;
  private hasModel = false;
  private colors: Colors | null = null;
  private grid: GridHelper | null = null;
  private parts: Part[] = [];
  private section: Section | "off" = "off";
  private hovered = -1;
  private pickAt: { x: number; y: number } | null = null;
  private pickFrame = 0;
  private frameRequested = false;

  constructor(private readonly container: HTMLElement) {
    const canvas = this.renderer.domElement;
    container.append(canvas);
    this.renderer.localClippingEnabled = true;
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
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointerleave", this.onPointerLeave);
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
    const contour = new Color(contourColor(colors.background));
    for (const { edges } of this.parts)
      if (edges) (edges.material as LineBasicMaterial).color.copy(contour);
    this.requestFrame();
  }

  /** Draws the model and returns what its parts are called, for the parts menu. */
  setModel(parts: ModelPart[]): string[] {
    const first = !this.hasModel;
    this.hasModel = true;
    this.bounds.makeEmpty();
    for (const { geometry } of parts) {
      geometry.computeBoundingBox();
      geometry.computeBoundingSphere();
      this.bounds.union(geometry.boundingBox!);
    }
    // The sphere of the whole, from the spheres of its parts.
    const center = this.bounds.getCenter(new Vector3());
    this.sphere.set(
      center,
      Math.max(
        ...parts.map(({ geometry }) => {
          const sphere = geometry.boundingSphere!;
          return center.distanceTo(sphere.center) + sphere.radius;
        }),
      ),
    );
    this.draw(parts);
    const growth = this.sphere.radius / this.fittedRadius;
    if (first || growth > REFIT_GROWTH || growth < 1 / REFIT_GROWTH)
      this.look("fit");
    return parts.map((part) => part.name);
  }

  /** Cuts the model open along an axis, so how its parts fit together shows. */
  setSection(section: Section | "off"): void {
    this.section = section;
    this.applySection();
    this.requestFrame();
  }

  /** Shows every part, or just the one at `index`. */
  setPart(index: number | null): void {
    this.highlight(-1);
    this.parts.forEach((part, i) => {
      part.mesh.visible = index === null || index === i;
    });
    this.applySection();
    this.requestFrame();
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
    cancelAnimationFrame(this.pickFrame);
    this.observer.disconnect();
    this.controls.removeEventListener("change", this.requestFrame);
    this.controls.dispose();
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("mousedown", this.onMiddleDown);
    canvas.removeEventListener("pointermove", this.onPointerMove);
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    canvas.removeEventListener("pointerleave", this.onPointerLeave);
    canvas.removeEventListener("webglcontextrestored", this.requestFrame);
    disposeChildren(this.drawn);
    this.renderer.dispose();
    // Frees the WebGL context at once: browsers only allow a few at a time.
    this.renderer.forceContextLoss();
    canvas.remove();
  }

  private draw(parts: ModelPart[]): void {
    disposeChildren(this.drawn);
    this.grid = null;
    this.hovered = -1;
    // Every cross-section is the same quad, laid on whichever plane is doing the cutting.
    const reach = this.sphere.radius * 4;
    const capGeometry = new PlaneGeometry(reach, reach);
    const contour = new Color(
      contourColor(this.colors?.background ?? "#000000"),
    );
    this.parts = parts.map((part, index) => {
      const { geometry } = part;
      const material = materialFor(part, index);
      const mesh = new Mesh(geometry, material);
      this.drawn.add(mesh);
      let edges: LineSegments | null = null;
      if (
        geometry.getAttribute("position").count / 3 <=
        MAX_CREASED_TRIANGLES
      ) {
        edges = new LineSegments(
          new EdgesGeometry(geometry, CREASE_DEGREES),
          new LineBasicMaterial({ color: contour }),
        );
        this.drawn.add(edges);
      }
      const cut = this.makeCut(mesh, material, capGeometry, index);
      return { mesh, edges, material, cut };
    });
    this.applySection();
    this.grid = this.makeGrid();
    this.drawn.add(this.grid);
    this.requestFrame();
  }

  /**
   * The passes that fill in what a section plane cuts through a part. Its back faces count up into the
   * stencil buffer and its front faces count down, so a pixel on the plane is left odd exactly where a
   * sight-line runs inside the solid. That is also how a hollow part stays hollow: a line crossing its
   * walls twice counts back to even, so only the walls themselves fill in.
   *
   * shortcut: it counts winding, so a model with faces wound both ways fills in patchily. Detect and
   * repair the winding first if a scanned model ever sections badly.
   */
  private makeCut(
    mesh: Mesh,
    material: MeshStandardMaterial,
    capGeometry: PlaneGeometry,
    index: number,
  ): Cut {
    // Each part counts from an empty buffer and clears it once drawn, so parts don't bleed into each other.
    const order = index * 3;
    const back = new Mesh(
      mesh.geometry,
      countMaterial(BackSide, IncrementWrapStencilOp),
    );
    const front = new Mesh(
      mesh.geometry,
      countMaterial(FrontSide, DecrementWrapStencilOp),
    );
    back.renderOrder = order + 1;
    front.renderOrder = order + 2;
    const cap = new Mesh(
      capGeometry,
      new MeshStandardMaterial({
        color: material.color,
        roughness: 0.9,
        metalness: 0,
        side: DoubleSide,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: NotEqualStencilFunc,
        stencilFail: ReplaceStencilOp,
        stencilZFail: ReplaceStencilOp,
        stencilZPass: ReplaceStencilOp,
      }),
    );
    cap.renderOrder = order + 3;
    cap.onAfterRender = () => this.renderer.clearStencil();
    this.drawn.add(back, front, cap);
    return { back, front, cap };
  }

  private applySection(): void {
    const plane = this.plane();
    for (const { mesh, edges, material, cut } of this.parts) {
      material.clippingPlanes = plane;
      material.needsUpdate = true;
      if (edges) {
        (edges.material as LineBasicMaterial).clippingPlanes = plane;
        edges.visible = mesh.visible;
      }
      const on = plane !== null && mesh.visible;
      cut.back.visible = on;
      cut.front.visible = on;
      cut.cap.visible = on;
      if (!on) continue;
      const [only] = plane;
      for (const pass of [cut.back, cut.front]) {
        const counting = pass.material as MeshBasicMaterial;
        counting.clippingPlanes = [only];
        counting.needsUpdate = true;
      }
      cut.cap.position.copy(only.coplanarPoint(new Vector3()));
      cut.cap.lookAt(
        cut.cap.position.x - only.normal.x,
        cut.cap.position.y - only.normal.y,
        cut.cap.position.z - only.normal.z,
      );
    }
  }

  /** A plane through the middle of the model, cutting away the half behind it. */
  private plane(): Plane[] | null {
    if (this.section === "off") return null;
    const plane = new Plane(new Vector3(...SECTION_AXES[this.section]), 0);
    plane.constant = -plane.normal.dot(this.sphere.center);
    return [plane];
  }

  private readonly onPointerMove = (event: PointerEvent) => {
    // A finger only moves while dragging, which orbits; a tap highlights on pointerdown instead.
    if (event.pointerType !== "mouse") return;
    this.queuePick(event.clientX, event.clientY);
  };

  private readonly onPointerDown = (event: PointerEvent) =>
    this.queuePick(event.clientX, event.clientY);

  private readonly onPointerLeave = (event: PointerEvent) => {
    // A finger's pointer is gone once it lifts, which would clear the highlight straight after a tap.
    if (event.pointerType !== "mouse") return;
    this.highlight(-1);
  };

  /** At most one pick per frame: a scan's worth of triangles is too much to walk on every move. */
  private queuePick(x: number, y: number): void {
    this.pickAt = { x, y };
    if (this.pickFrame) return;
    this.pickFrame = requestAnimationFrame(() => {
      this.pickFrame = 0;
      const at = this.pickAt;
      if (at) this.pick(at.x, at.y);
    });
  }

  private pick(x: number, y: number): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(
      ((x - rect.left) / rect.width) * 2 - 1,
      -((y - rect.top) / rect.height) * 2 + 1,
    );
    this.ray.setFromCamera(this.pointer, this.camera);
    const shown = this.parts.filter((part) => part.mesh.visible);
    const hits = this.ray.intersectObjects(
      shown.map((part) => part.mesh),
      false,
    );
    // A cut-away part is no longer under the pointer, though the ray still meets it.
    const [plane] = this.plane() ?? [];
    const hit = plane
      ? hits.find((each) => plane.distanceToPoint(each.point) >= 0)
      : hits[0];
    this.highlight(
      hit ? shown.findIndex((part) => part.mesh === hit.object) : -1,
    );
  }

  private highlight(index: number): void {
    if (index === this.hovered) return;
    const previous = this.parts[this.hovered];
    if (previous) previous.material.emissive.setScalar(0);
    this.hovered = index;
    const part = this.parts[index];
    // Glows in its own colour rather than another's, so the part stays recognisable.
    if (part)
      part.material.emissive
        .copy(part.material.color)
        .multiplyScalar(HIGHLIGHT);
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

/** A pass that only counts a part's faces into the stencil buffer, and draws nothing itself. */
function countMaterial(side: Side, op: StencilOp): MeshBasicMaterial {
  return new MeshBasicMaterial({
    side,
    depthWrite: false,
    // Counts every face along the sight-line, whether or not something nearer hides it.
    depthTest: false,
    colorWrite: false,
    stencilWrite: true,
    stencilFunc: AlwaysStencilFunc,
    stencilFail: op,
    stencilZFail: op,
    stencilZPass: op,
  });
}

/** The file's own material when it has one, and a colour of ours when it doesn't. */
function materialFor(part: ModelPart, index: number): MeshStandardMaterial {
  const file = part.material;
  if (file instanceof MeshStandardMaterial) {
    const material = file.clone();
    // A cut model has to show its inside, and a file may cull the faces that are.
    material.side = DoubleSide;
    // Leaves the crease edges drawn on the surface in front of it.
    material.polygonOffset = true;
    material.polygonOffsetFactor = 1;
    material.polygonOffsetUnits = 1;
    return material;
  }
  return new MeshStandardMaterial({
    // glTF only ever hands back these two, and only they carry a colour.
    color:
      (file instanceof MeshBasicMaterial ? file.color : undefined) ??
      PART_COLORS[index % PART_COLORS.length],
    roughness: 0.75,
    metalness: 0.05,
    side: DoubleSide,
    // Leaves the edges drawn on the surface in front of it.
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
}

function describeModel(parts: ModelPart[]): string {
  const box = new Box3();
  let triangles = 0;
  for (const { geometry } of parts) {
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    box.union(geometry.boundingBox!);
    triangles += geometry.getAttribute("position").count / 3;
  }
  const size = box.getSize(new Vector3());
  const mm = (value: number) => String(Math.round(value * 100) / 100);
  const count = parts.length > 1 ? ` · ${parts.length} parts` : "";
  return `${mm(size.x)} × ${mm(size.y)} × ${mm(size.z)} mm · ${triangles.toLocaleString()} triangles${count}`;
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
  const [partNames, setPartNames] = useState<string[]>([]);
  const [part, setPart] = useState<number | null>(null);
  const [section, setSection] = useState<Section | "off">("off");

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
        const parts = await parseModel(
          await response.arrayBuffer(),
          view.file.name,
        );
        if (cancelled) {
          parts.forEach((part) => part.geometry.dispose());
          return;
        }
        // The parts of a new model aren't the ones of the last one.
        setPartNames(
          scene.current?.setModel(parts) ?? parts.map((p) => p.name),
        );
        setPart(null);
        setDescription(describeModel(parts));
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
  }, [view.id, view.file.name, fileUrl]);

  // Thrown rather than shown, so the panel's error boundary catches it and offers the download.
  if (failed && failed.id === view.id) throw failed.error;

  const partItems: [string, string][] = partNames.map((name, index) => [
    String(index),
    name,
  ]);

  return (
    <div className={styles.viewer}>
      <div className={styles.toolbar}>
        <span className={styles.description}>
          {description ?? view.file.name}
        </span>
        {partNames.length > 1 && (
          <Menu
            label={part === null ? "Parts" : partNames[part]}
            disabled={!drawn}
            selected={part === null ? "all" : String(part)}
            items={[["all", "All parts"], ...partItems]}
            onPick={(value) => {
              const next = value === "all" ? null : Number(value);
              setPart(next);
              scene.current?.setPart(next);
            }}
          />
        )}
        <Menu
          label={
            section === "off" ? "Section" : `Section ${section.toUpperCase()}`
          }
          disabled={!drawn}
          selected={section}
          items={SECTION_MENU}
          onPick={(value) => {
            setSection(value);
            scene.current?.setSection(value);
          }}
        />
        <Menu
          label="View"
          disabled={!drawn}
          items={MENU}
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

function Menu<V extends string>({
  label,
  disabled,
  items,
  selected,
  onPick,
}: {
  label: string;
  disabled?: boolean;
  items: readonly (readonly [V, string])[];
  /** Marks the item that's on, for a menu that picks a state rather than does something. */
  selected?: V;
  onPick: (value: V) => void;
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
      <div className={styles.menuButton}>
        <Button
          variant="secondary"
          size="small"
          disabled={disabled}
          aria-expanded={open}
          aria-haspopup="menu"
          onClick={() => setOpen(!open)}
        >
          {label}
        </Button>
      </div>
      {open && (
        <div className={styles.menuItems} role="menu">
          {items.map(([value, text]) => (
            <button
              key={value}
              type="button"
              role={selected === undefined ? "menuitem" : "menuitemradio"}
              aria-checked={
                selected === undefined ? undefined : selected === value
              }
              className={styles.menuItem}
              onClick={() => {
                onPick(value);
                setOpen(false);
              }}
            >
              {text}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
