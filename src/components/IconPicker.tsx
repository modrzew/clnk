import { useEffect, useRef, useState } from "react";
import { LuSmilePlus } from "react-icons/lu";
import { cx } from "../lib/cx";
import { IconButton } from "./Button";
import { Dialog } from "./Dialog";
import styles from "./IconPicker.module.css";

/** A curated set of common emojis, each with keywords to search by. */
const EMOJIS: [string, string][] = [
  // Faces and feelings
  ["😀", "grinning happy smile face"],
  ["😄", "smile joy happy"],
  ["😁", "grin happy"],
  ["😂", "laugh tears joy"],
  ["🤣", "lol laugh rofl"],
  ["😊", "smile blush happy shy"],
  ["😇", "angel innocent halo"],
  ["🙂", "smile slight happy"],
  ["😉", "wink flirty"],
  ["😍", "heart eyes love adore"],
  ["🥰", "love adore affection"],
  ["😘", "kiss love"],
  ["😋", "yum tasty delicious"],
  ["🤪", "silly crazy goofy"],
  ["🤩", "star struck excited wow"],
  ["🥳", "party celebrate hooray"],
  ["😎", "cool sunglasses swag"],
  ["🤓", "nerd glasses smart"],
  ["🧐", "fancy investigate monitor"],
  ["🤔", "thinking hmm consider"],
  ["😐", "neutral meh blank"],
  ["🙄", "eye roll annoyed"],
  ["😏", "smirk"],
  ["😢", "cry sad tear"],
  ["😭", "sob cry sad"],
  ["😤", "triumph frustrated huff"],
  ["😠", "angry mad"],
  ["😡", "angry mad rage"],
  ["🤯", "mind blown"],
  ["😈", "devil evil mischievous"],
  ["👻", "ghost spooky halloween"],
  ["💀", "skull dead death"],
  ["🤖", "robot ai"],
  ["👽", "alien space"],
  ["💩", "poop"],
  ["🙈", "see no evil monkey"],
  ["🙉", "hear no evil monkey"],
  ["🙊", "speak no evil monkey"],
  ["🤡", "clown"],
  ["👹", "ogre monster"],
  ["👺", "goblin tengu"],
  ["🧙", "wizard mage witch"],
  ["🧛", "vampire"],
  ["🧜", "mermaid"],
  ["🦸", "superhero hero"],
  // Gestures and people
  ["👍", "thumbs up yes ok like"],
  ["👎", "thumbs down no dislike"],
  ["👌", "ok perfect"],
  ["👏", "clap applause"],
  ["🙌", "raise hooray celebrate"],
  ["🙏", "pray thanks please namaste"],
  ["👋", "wave hello hi goodbye"],
  ["🤝", "handshake deal"],
  ["💪", "muscle strong flex"],
  ["✌️", "peace victory"],
  ["🤞", "fingers crossed luck"],
  ["🫶", "heart love hands"],
  ["👀", "eyes look see watch"],
  ["🧠", "brain think smart"],
  ["🫡", "salute yes sir"],
  // Hearts
  ["❤️", "heart love red"],
  ["🧡", "orange heart"],
  ["💛", "yellow heart"],
  ["💚", "green heart"],
  ["💙", "blue heart"],
  ["💜", "purple heart"],
  ["🖤", "black heart"],
  ["🤍", "white heart"],
  ["💔", "broken heart sad"],
  ["💖", "sparkling heart love"],
  ["💕", "two hearts love"],
  ["💘", "cupid heart love"],
  ["💝", "gift heart"],
  ["❣️", "heart exclamation"],
  ["💌", "love letter envelope"],
  // Sparkles and weather
  ["✨", "sparkles magic star shine"],
  ["⭐", "star favorite"],
  ["🌟", "glowing star"],
  ["💫", "dizzy star"],
  ["🌠", "shooting star wish"],
  ["🔥", "fire hot lit flame"],
  ["💧", "droplet water"],
  ["🌈", "rainbow"],
  ["☀️", "sun weather bright"],
  ["🌙", "moon night"],
  ["❄️", "snow winter cold"],
  ["⚡", "lightning bolt electric fast"],
  ["💥", "collision explosion"],
  // Plants
  ["🌸", "flower blossom cherry spring"],
  ["🌹", "rose love flower"],
  ["🌻", "sunflower"],
  ["🌷", "tulip flower"],
  ["💐", "bouquet flowers"],
  ["🌱", "seedling grow plant"],
  ["🌲", "tree pine evergreen"],
  ["🌳", "tree"],
  ["🌵", "cactus"],
  ["🍀", "clover lucky irish"],
  ["🍁", "leaf maple autumn"],
  ["🍄", "mushroom"],
  ["🪷", "lotus"],
  ["🌾", "sheaf rice wheat"],
  // Animals
  ["🐶", "dog puppy"],
  ["🐱", "cat kitten"],
  ["🦊", "fox"],
  ["🐻", "bear"],
  ["🐼", "panda"],
  ["🐨", "koala"],
  ["🐯", "tiger"],
  ["🦁", "lion"],
  ["🐮", "cow"],
  ["🐷", "pig"],
  ["🐸", "frog"],
  ["🐵", "monkey"],
  ["🐔", "chicken"],
  ["🐧", "penguin"],
  ["🐦", "bird"],
  ["🦉", "owl"],
  ["🦇", "bat"],
  ["🐺", "wolf"],
  ["🐴", "horse"],
  ["🦄", "unicorn"],
  ["🐝", "bee"],
  ["🦋", "butterfly"],
  ["🐌", "snail"],
  ["🐞", "ladybug"],
  ["🐢", "turtle"],
  ["🐍", "snake"],
  ["🐙", "octopus"],
  ["🐬", "dolphin"],
  ["🐳", "whale"],
  ["🦖", "dinosaur dino"],
  // Food
  ["🍎", "apple fruit red"],
  ["🍊", "orange fruit"],
  ["🍌", "banana fruit"],
  ["🍉", "watermelon fruit"],
  ["🍇", "grapes fruit"],
  ["🍓", "strawberry fruit"],
  ["🍒", "cherry fruit"],
  ["🍑", "peach fruit"],
  ["🍍", "pineapple fruit"],
  ["🥑", "avocado"],
  ["🍅", "tomato"],
  ["🥕", "carrot"],
  ["🌽", "corn"],
  ["🍞", "bread toast"],
  ["🧀", "cheese"],
  ["🍳", "egg fry cooking"],
  ["🍔", "burger fast food"],
  ["🍕", "pizza slice"],
  ["🍟", "fries fast food"],
  ["🌮", "taco"],
  ["🍿", "popcorn"],
  ["🍰", "cake slice"],
  ["🎂", "birthday cake"],
  ["🍦", "ice cream"],
  ["🍩", "donut"],
  ["🍪", "cookie"],
  ["🍫", "chocolate"],
  ["🍬", "candy sweet"],
  ["☕", "coffee tea hot drink"],
  ["🍵", "tea green drink"],
  ["🧃", "juice drink box"],
  ["🍺", "beer drink"],
  ["🍷", "wine drink"],
  ["🥂", "cheers champagne"],
  ["🍹", "cocktail tropical drink"],
  ["🍾", "champagne pop celebration"],
  ["🥛", "glass milk"],
  ["🧋", "bubble tea boba"],
  // Sports and games
  ["⚽", "soccer football ball"],
  ["🏀", "basketball ball"],
  ["🎾", "tennis ball"],
  ["🏈", "football american"],
  ["🎮", "game controller video game play"],
  ["🎲", "dice game random"],
  ["🧩", "puzzle piece"],
  ["🎯", "target bullseye goal aim"],
  ["🏆", "trophy winner award"],
  ["🥇", "gold medal first"],
  ["🎖️", "medal military award"],
  ["👑", "crown king queen royalty"],
  ["🎨", "art palette paint design"],
  // Music
  ["🎤", "microphone sing karaoke"],
  ["🎧", "headphone music listen"],
  ["🎸", "guitar music rock"],
  ["🎹", "piano music keyboard"],
  ["🥁", "drum music"],
  ["🎻", "violin music"],
  // Party
  ["🎉", "party tada celebrate"],
  ["🎊", "confetti party celebrate"],
  ["🎈", "balloon party"],
  ["🎁", "gift present birthday"],
  ["🎀", "ribbon bow"],
  ["🎃", "halloween pumpkin spooky"],
  // Travel
  ["🚗", "car"],
  ["🚕", "taxi"],
  ["🚌", "bus"],
  ["🏎️", "race car fast"],
  ["🚓", "police car"],
  ["🚒", "fire truck"],
  ["🚑", "ambulance"],
  ["🚜", "tractor farm"],
  ["🏍️", "motorcycle"],
  ["🚲", "bicycle bike cycling"],
  ["🛴", "scooter"],
  ["✈️", "plane flight travel"],
  ["🚀", "rocket launch ship space"],
  ["🛸", "ufo space alien"],
  ["⛵", "sailboat boat"],
  ["🚢", "ship ferry cruise"],
  // Places
  ["🏠", "house home"],
  ["🏢", "office building"],
  ["🏰", "castle"],
  ["🏥", "hospital"],
  ["🏫", "school"],
  ["🗼", "tokyo tower landmark"],
  ["🗽", "statue liberty landmark"],
  ["⛪", "church"],
  ["🕌", "mosque"],
  ["🌍", "globe world earth"],
  ["🗺️", "map"],
  ["🧭", "compass"],
  ["⛰️", "mountain"],
  ["🌋", "volcano"],
  ["🏕️", "camping tent"],
  ["🏖️", "beach"],
  ["🏝️", "desert island"],
  ["🌊", "wave water ocean sea"],
  ["🗻", "mount fuji mountain"],
  ["🌌", "galaxy milky way space"],
  // Work and objects
  ["💼", "briefcase work job"],
  ["📁", "folder"],
  ["📂", "folder open"],
  ["📅", "calendar date event"],
  ["📌", "pin location"],
  ["📎", "paperclip attach"],
  ["✂️", "scissors cut"],
  ["📝", "memo note pencil write"],
  ["✏️", "pencil write"],
  ["🔍", "search magnify zoom find"],
  ["🔒", "lock security private"],
  ["🔓", "unlock open"],
  ["🔑", "key"],
  ["🔨", "hammer tool build"],
  ["🛠️", "tools fix wrench"],
  ["⚙️", "gear settings cog config"],
  ["💡", "idea bulb light think"],
  ["🔔", "bell notification ring"],
  ["📣", "megaphone announce shout"],
  ["✅", "check done yes complete"],
  ["❌", "cross no delete remove"],
  ["❓", "question mark help"],
  ["❗", "exclamation mark warning"],
  ["📊", "chart bar graph data"],
  ["📈", "chart up growth trend"],
  ["📉", "chart down decline"],
  ["💰", "money bag cash rich"],
  ["💳", "credit card payment"],
  ["💎", "gem diamond jewel"],
  ["📦", "package box shipping"],
  ["🛒", "cart shopping buy"],
  ["🏪", "store shop"],
  ["🧰", "toolbox"],
  ["🔗", "link chain url"],
  ["🏷️", "label tag price"],
  ["🔖", "bookmark"],
  ["🕐", "clock time hour"],
  ["⏰", "alarm clock wake"],
  ["⌛", "hourglass time sand"],
  ["💻", "laptop computer work"],
  ["🖥️", "desktop computer"],
  ["📱", "phone mobile smartphone"],
  ["⌨️", "keyboard type"],
  ["🖱️", "mouse computer click"],
  ["🔋", "battery power"],
  ["💾", "floppy save disk"],
  ["🖨️", "printer"],
  ["📷", "camera photo picture"],
  ["🎥", "camera video movie film"],
  ["🔦", "flashlight torch"],
  ["🪄", "magic wand"],
  ["🔮", "crystal ball magic fortune"],
  ["💉", "syringe vaccine shot"],
  ["💊", "pill medicine health"],
  ["🩺", "stethoscope health doctor"],
  ["⚖️", "scale balance law justice"],
  ["🪙", "coin money"],
  // Home and cleaning
  ["🚪", "door"],
  ["🛏️", "bed sleep"],
  ["🛋️", "couch sofa living"],
  ["🚿", "shower"],
  ["🛁", "bath"],
  ["🧹", "broom clean sweep"],
  ["🧼", "soap"],
  ["🪣", "bucket"],
  // Communication
  ["💬", "comment chat message speech"],
  ["🗨️", "speech chat bubble"],
];

interface IconPickerProps {
  /** The stored icon, or null for none. */
  value: string | null;
  /** Called with the picked icon, or null for "none". */
  onPick: (icon: string | null) => void;
}

/** Picks a chat or project icon from a curated set of emojis. "None" is the first option. */
export function IconPicker({ value, onPick }: IconPickerProps) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = EMOJIS.filter(
    ([emoji, keywords]) =>
      !needle || emoji.includes(needle) || keywords.includes(needle),
  );

  return (
    <div className={styles.picker}>
      <input
        type="search"
        className={styles.search}
        placeholder="Search, e.g. rocket"
        value={query}
        autoFocus
        onChange={(event) => setQuery(event.target.value)}
        aria-label="Search emojis"
      />
      <div className={styles.grid}>
        <button
          type="button"
          className={cx(styles.option, value === null && styles.selected)}
          onClick={() => onPick(null)}
          aria-pressed={value === null}
          aria-label="None"
          title="None"
        />
        {matches.map(([emoji, keywords]) => (
          <button
            key={emoji}
            type="button"
            className={cx(styles.option, value === emoji && styles.selected)}
            onClick={() => onPick(emoji)}
            aria-pressed={value === emoji}
            aria-label={keywords}
            title={keywords}
          >
            {emoji}
          </button>
        ))}
        {matches.length === 0 && (
          <p className={styles.more}>No emojis match “{query}”.</p>
        )}
      </div>
    </div>
  );
}

/** Touch devices get the modal, desktop a flyout under the button. Same check as the Composer's. */
const isTouch = () => window.matchMedia("(pointer: coarse)").matches;

interface IconPickerButtonProps {
  icon: string | null;
  /** The trigger's accessible name, e.g. "Set chat icon". */
  label: string;
  onPick: (icon: string | null) => void;
}

/**
 * A header button that opens the icon picker: an inline flyout on desktop, a modal on touch.
 * Both close on a click outside or on Escape.
 */
export function IconPickerButton({
  icon,
  label,
  onPick,
}: IconPickerButtonProps) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  const pick = (next: string | null) => {
    setOpen(false);
    onPick(next);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div className={styles.wrap} ref={wrap}>
      <IconButton
        aria-label={label}
        title={label}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <LuSmilePlus size={16} aria-hidden />
      </IconButton>
      {open &&
        (isTouch() ? (
          <Dialog open onClose={() => setOpen(false)} label="Choose an icon">
            <IconPicker value={icon} onPick={pick} />
          </Dialog>
        ) : (
          <div className={styles.flyout}>
            <IconPicker value={icon} onPick={pick} />
          </div>
        ))}
    </div>
  );
}
