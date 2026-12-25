// Works out each locale's patterns from Bun's ICU with formatToParts.
//
//   bun install --cwd codegen
//   bun codegen/generate.ts
//
// Reading every locale in every calendar is slow, so the work is shared
// between one Bun process per CPU. Each writes its locales to
// `codegen/.cache/`, and the main process writes the files.

import { $ } from "bun";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import {
  CALENDARS,
  type CalendarId,
  FIRST_DAY,
  type Math_,
  calendarMath,
  checkEveryDay,
} from "./calendars.ts";
import * as erlang from "./erlang.ts";
import { decimalIn, type FieldsData, fieldsData, minusIn } from "./fields.ts";
import { calendarFixtures, fieldFixtures, fixtures } from "./fixtures.ts";
import { LOCALES } from "./locales.ts";
import { packer } from "./pack.ts";
import {
  type Formats,
  HOUR_CYCLES,
  type HourCycle,
  defaultCalendar,
  defaultHourCycle,
  formats,
  localDigits,
  NUMBERING_SYSTEMS,
} from "./patterns.ts";
import { requirePinnedBun } from "./runtime.ts";
import { PATH as ZONES_PATH, zonesModule } from "./zones.ts";

requirePinnedBun("codegen/generate.ts");

const ROOT = join(import.meta.dir, "..");
const CACHE = join(import.meta.dir, ".cache");
const RUNTIME = `Bun ${Bun.version}, ICU ${process.versions.icu}`;

// Every calendar ICU has must be one glintl knows, or the Gleam `Calendar`
// type is out of date.
const icuCalendars = Intl.supportedValuesOf("calendar");

const newCalendar = icuCalendars.find(
  (id) => !CALENDARS.some((c) => c.id === id),
);

if (newCalendar) {
  throw new Error(`ICU has a new calendar: ${newCalendar}`);
}

type LocaleData = {
  tag: string;
  calendar: string;
  digits: string[];
  hourCycle: HourCycle;
  // Each calendar has its formats, then its formats in each hour cycle.
  formats: Formats[][];
  // What each calendar's matcher needs for fields.
  fields: FieldsData[];
};

// Each calendar's maths is worked out and checked once in its own process,
// then shared through the cache. JSON has no -Infinity, so the cache stores
// it as a string.
const mathPath = (id: CalendarId) => join(CACHE, `math-${id}.json`);
const maths = new Map<CalendarId, Math_>();

function readMath(id: CalendarId): Math_ {
  const math: Math_ = JSON.parse(readFileSync(mathPath(id), "utf8"), (_, v) =>
    v === "-Infinity" ? -Infinity : v,
  );

  maths.set(id, math);

  return math;
}

function mathFor(id: CalendarId): Math_ {
  return maths.get(id) ?? readMath(id);
}

function readLocale(tag: string): LocaleData {
  const digits = localDigits(tag);

  return {
    tag,
    calendar: defaultCalendar(tag),
    digits,
    hourCycle: defaultHourCycle(tag),
    formats: CALENDARS.map(({ id }) => {
      const base = formats(tag, id, mathFor(id), digits);

      return [
        base,
        ...HOUR_CYCLES.map((cycle) =>
          formats(tag, id, mathFor(id), digits, cycle, base),
        ),
      ];
    }),
    fields: CALENDARS.map(({ id }) => fieldsData(tag, id, mathFor(id), digits)),
  };
}

// --- Workers ------------------------------------------------------------------

const mathArgument = process.argv.indexOf("--math");

if (mathArgument >= 0) {
  const wanted = process.argv[mathArgument + 1];
  const calendar = CALENDARS.find((c) => c.id === wanted);

  if (calendar === undefined) {
    throw new Error(`Unknown calendar: ${wanted}`);
  }

  const { id } = calendar;
  const math = calendarMath(id);
  const days = checkEveryDay(id, math);
  await Bun.write(
    mathPath(id),
    JSON.stringify(math, (_, v) => (v === -Infinity ? "-Infinity" : v)),
  );
  console.log(`Checked ${id} against ICU on ${days} days.`);
  process.exit(0);
}

const shardArgument = process.argv.indexOf("--shard");

if (shardArgument >= 0) {
  const shard = process.argv[shardArgument + 1];
  const [index, count] = shard?.split("/").map(Number) ?? [];

  if (index === undefined || count === undefined) {
    throw new Error(`Bad shard: ${shard}`);
  }

  const results = LOCALES.filter((_, n) => n % count === index).map(([, tag]) =>
    readLocale(tag),
  );

  await Bun.write(join(CACHE, `${index}.json`), JSON.stringify(results));
  process.exit(0);
}

// `--reuse-cache` writes the files again from the ICU data that a
// `--keep-cache` run left behind. It helps when working on the output.
const reuse = process.argv.includes("--reuse-cache");
const keep = reuse || process.argv.includes("--keep-cache");

if (!reuse) {
  rmSync(CACHE, { recursive: true, force: true });
  mkdirSync(CACHE, { recursive: true });
}

const spawn = (args: string[]) =>
  Bun.spawn(["bun", import.meta.path, ...args], {
    stdout: "inherit",
    stderr: "inherit",
  }).exited;

console.log(`Working out ${CALENDARS.length} calendars...`);

const mathExits = reuse
  ? []
  : await Promise.all(CALENDARS.map(({ id }) => spawn(["--math", id])));

if (mathExits.some((code) => code !== 0)) {
  throw new Error("A calendar failed");
}

// `data.gleam` has Gregorian's maths written by hand, so check it against ICU.
const gregorianMath = mathFor("gregory");

const gregorian = JSON.stringify(
  gregorianMath.kind === "proleptic" && [
    gregorianMath.eras,
    gregorianMath.julianBefore,
  ],
);

const expected = JSON.stringify([
  [
    { start: FIRST_DAY, era: 0, base: 0, sign: 1 },
    { start: -Infinity, era: 1, base: 1, sign: -1 },
  ],
  -Infinity,
]);

if (gregorian !== expected) {
  throw new Error(
    `Update \`gregorian\` in data.gleam: ICU now says ${gregorian}`,
  );
}

const SHARD = /^\d+\.json$/;

const workers = reuse
  ? readdirSync(CACHE).filter((f) => SHARD.test(f)).length
  : availableParallelism();

console.log(`Reading ${LOCALES.length} locales in ${workers} processes...`);

const exits = reuse
  ? []
  : await Promise.all(
      Array.from({ length: workers }, (_, i) =>
        spawn(["--shard", `${i}/${workers}`]),
      ),
    );

if (exits.some((code) => code !== 0)) {
  throw new Error("A worker failed");
}

const shards = await Promise.all(
  Array.from({ length: workers }, (_, i): Promise<LocaleData[]> =>
    Bun.file(join(CACHE, `${i}.json`)).json(),
  ),
);

const byTag = new Map(shards.flat().map((data) => [data.tag, data]));

// --- Erlang -------------------------------------------------------------------

const ERLANG = "src/glintl/internal/generated/erlang";

["src/glintl/locale", "src/glintl/internal/generated"].forEach((dir) =>
  rmSync(join(ROOT, dir), { recursive: true, force: true }),
);

async function write(path: string, contents: string): Promise<void> {
  await Bun.write(join(ROOT, path), contents);
}

const packed = packer();

const localeNumbers = new Map(
  LOCALES.map(([, tag]) => {
    const data = byTag.get(tag)!;

    return [
      tag,
      packed.locale(data.digits, data.hourCycle, data.formats, data.fields),
    ];
  }),
);

const tables = packed.tables();

const DATA_TABLES = [
  "tokens",
  "patterns",
  "formats",
  "digits",
  "locales",
  "fields",
  "field_entries",
  "field_texts",
  "field_runs",
  "field_strings",
] as const;

// Lists the calendar names and `HourCycle` values in the order the packed
// data numbers them, so `glintl.gleam` doesn't need its own copy.
const ORDERS = [
  ["calendars", CALENDARS.map(({ id }) => erlang.string(id))],
  ["hour_cycles", HOUR_CYCLES.map((cycle) => erlang.atom(cycle))],
] as const;

// Each locale's own symbol, then the symbols that change with the numbering
// system, by digits number.
const symbolsIn = (read: (tag: string, numberingSystem: string) => string) =>
  LOCALES.map(([, tag]): [string, string, [number, string][]] => {
    const own = read(
      tag,
      new Intl.DateTimeFormat(tag).resolvedOptions().numberingSystem,
    );

    return [
      tag,
      own,
      NUMBERING_SYSTEMS.flatMap((ns, i): [number, string][] => {
        const found = read(tag, ns);

        return found === own ? [] : [[packed.numberingSystems[i]!, found]];
      }),
    ];
  }).filter(([, , found]) => found.length > 0);

const symbolList = (found: [number, string][]) =>
  `[${found.map(([n, s]) => `{${n}, ${erlang.string(s)}}`).join(", ")}]`;

const decimals = symbolsIn(decimalIn);
const minusSigns = symbolsIn(minusIn);

// Each numbering system's name by its digits number, then its digits number
// by its name.
const numberingNames = NUMBERING_SYSTEMS.map((ns, i): [number, string] => [
  packed.numberingSystems[i]!,
  ns,
]).sort(([a], [b]) => a - b);

if (numberingNames.some(([n], i) => n !== i)) {
  throw new Error("Two numbering systems have the same digits");
}

await write(
  `${ERLANG}/glintl_generated_data.erl`,
  erlang.module(
    "glintl_generated_data",
    erlang.header(),
    [
      ...[...DATA_TABLES, ...ORDERS.map(([name]) => name)].map(
        (name) => `${name}/0`,
      ),
      "numbering_system_names/0",
      "numbering_system/1",
      "decimals/1",
      "minus_signs/1",
    ],
    [
      ...DATA_TABLES.map((name) => [
        `${name}() ->\n    ${erlang.tuple(tables[name])}`,
      ]),
      ...ORDERS.map(([name, atoms]) => [
        `${name}() ->\n    [${atoms.join(", ")}]`,
      ]),
      [
        `numbering_system_names() ->\n    ${erlang.tuple(numberingNames.map(([, ns]) => erlang.string(ns)))}`,
      ],
      [
        ...numberingNames.map(
          ([n, ns]) =>
            `numbering_system(${erlang.string(ns)}) ->\n    {ok, ${n}}`,
        ),
        "numbering_system(_) ->\n    {error, nil}",
      ],
      [
        ...decimals.map(
          ([tag, , found]) =>
            `decimals(${erlang.string(tag)}) ->\n    ${symbolList(found)}`,
        ),
        "decimals(_) ->\n    []",
      ],
      [
        ...minusSigns.map(
          ([tag, own, found]) =>
            `minus_signs(${erlang.string(tag)}) ->\n    {${erlang.string(own)}, ${symbolList(found)}}`,
        ),
        "minus_signs(_) ->\n    {<<>>, []}",
      ],
    ],
  ),
);

await Promise.all(
  CALENDARS.slice(1).map(({ id }) => {
    const name = `glintl_generated_calendar_${id.replaceAll("-", "_")}`;

    return write(
      `${ERLANG}/${name}.erl`,
      erlang.module(
        name,
        erlang.header(),
        ["math/0"],
        [[`math() ->\n${erlang.math(mathFor(id))}`]],
      ),
    );
  }),
);

await write(ZONES_PATH, zonesModule(erlang.header()));

// --- Gleam --------------------------------------------------------------------

function displayName(tag: string): string | undefined {
  return new Intl.DisplayNames("en-GB", { type: "language" }).of(tag);
}

function gleamCalendar(id: string): string {
  return CALENDARS.find((c) => c.id === id)!.gleam;
}

function gleamLocaleModule(tag: string): string {
  const calendar = gleamCalendar(byTag.get(tag)!.calendar);

  return `//// This is the locale for ${displayName(tag)}. Its tag is \`${tag}\`.
////
//// Generated by \`codegen/generate.ts\`. Do not edit.

import glintl.{type Locale}

/// Get the locale for ${displayName(tag)}.
pub fn locale() -> Locale {
  glintl.new_locale("${tag}", glintl.${calendar}, ${localeNumbers.get(tag)!})
}
`;
}

// Language and region tags, like "zh-TW", for locales whose tag has a script
// instead, like "zh-Hant". The aliases make those tags find that locale, not
// their language's default.
function aliases(): Map<string, string> {
  const known = new Set(LOCALES.map(([, tag]) => tag.toLowerCase()));
  const found = new Map<string, string>();

  LOCALES.forEach(([name, tag]) => {
    const full = new Intl.Locale(tag).maximize();
    const short = `${full.language}-${full.region}`.toLowerCase();

    if (known.has(short) || found.has(short)) {
      return;
    }

    if (new Intl.Locale(short).maximize().toString() === full.toString()) {
      found.set(short, name);
    }
  });

  return found;
}

function gleamLocalesModule(): string {
  const imports = LOCALES.map(([name]) => `import glintl/locale/${name}`).join(
    "\n",
  );

  const cases = [
    ...LOCALES.map(([name, tag]) => [tag.toLowerCase(), name]),
    ...aliases(),
  ]
    .map(([tag, name]) => `    "${tag}" -> Ok(${name}.locale())`)
    .join("\n");

  const list = LOCALES.map(([name]) => `${name}.locale()`).join(", ");

  return `//// This module is for finding a locale while your program is running. You
//// might get the tag from a user's settings or an \`Accept-Language\` header.
////
//// It refers to every locale. If you know which locales you need, import them
//// from \`glintl/locale\` instead.
////
//// Generated by \`codegen/generate.ts\`. Do not edit.

import gleam/list
import gleam/result
import gleam/string
import glintl.{type Locale}
import glintl/internal/accept_language
import glintl/internal/unicode_extension
${imports}

/// Get every locale glintl has.
pub fn all() -> List(Locale) {
  [${list}]
}

/// Find a locale from its BCP 47 tag.
///
/// \`\`\`gleam
/// from_tag("en-GB")
/// // -> Ok(en_gb.locale())
/// \`\`\`
///
/// Upper and lower case are treated the same, and so are \`_\` and \`-\`. If glintl
/// doesn't have a locale for the whole tag, it drops parts from the end until it
/// finds one.
///
/// \`\`\`gleam
/// from_tag("en-XX")
/// // -> Ok(en.locale())
///
/// from_tag("zh-TW")
/// // -> Ok(zh_hant.locale())
///
/// from_tag("xx")
/// // -> Error(Nil)
/// \`\`\`
///
/// Like Intl, it uses any calendar, hour cycle or numbering system the tag asks
/// for. A locale from \`"ja-JP-u-ca-japanese"\` uses the Japanese calendar.
///
/// Old language codes work too, so \`"iw"\` finds Hebrew.
pub fn from_tag(tag: String) -> Result(Locale, Nil) {
  let #(tag, keywords) = split(tag)
  find(tag) |> result.map(unicode_extension.apply(_, keywords))
}

/// Splits a tag into its lowercase base and its \`-u-\` settings.
fn split(tag: String) -> #(String, List(#(String, String))) {
  let #(base, keywords) =
    tag
    |> string.lowercase
    |> string.replace("_", "-")
    |> unicode_extension.split
  #(current_language(base), keywords)
}

/// Swaps an old language code for the one that replaced it, like Intl does.
fn current_language(tag: String) -> String {
  case string.split(tag, "-") {
    ["iw", ..rest] -> string.join(["he", ..rest], "-")
    ["in", ..rest] -> string.join(["id", ..rest], "-")
    ["ji", ..rest] -> string.join(["yi", ..rest], "-")
    ["mo", ..rest] -> string.join(["ro", ..rest], "-")
    _ -> tag
  }
}

/// Find the best locale for an \`Accept-Language\` header. It tries each language
/// in the order the header prefers, the same way \`from_tag\` does.
///
/// \`\`\`gleam
/// from_accept_language("fr-CH, fr;q=0.9, en;q=0.8")
/// // -> Ok(fr_ch.locale())
///
/// from_accept_language("xx, *")
/// // -> Error(Nil)
/// \`\`\`
pub fn from_accept_language(header: String) -> Result(Locale, Nil) {
  accept_language.tags(header) |> list.find_map(from_tag)
}

/// Pick the best of your supported locales for an \`Accept-Language\` header.
///
/// For each language in the header, in order of preference, it looks for that
/// exact locale. Then it tries the tag with parts dropped from the end, then any
/// supported locale in the same language. Like \`from_tag\`, it keeps any settings
/// the tag asks for.
///
/// \`\`\`gleam
/// let supported = [en_gb.locale(), fr.locale()]
///
/// negotiate("fr-CH, en;q=0.8", among: supported)
/// // -> Ok(fr.locale())
///
/// negotiate("en-AU", among: supported)
/// // -> Ok(en_gb.locale())
///
/// negotiate("de", among: supported)
/// // -> Error(Nil)
/// \`\`\`
pub fn negotiate(header: String, among supported: List(Locale)) -> Result(Locale, Nil) {
  accept_language.tags(header)
  |> list.find_map(fn(tag) {
    let #(tag, keywords) = split(tag)
    {
      use <- result.lazy_or(supported_match(tag, supported))
      let language = fn(tag) { string.split(tag, "-") |> list.first }
      list.find(supported, fn(locale) { language(key(locale)) == language(tag) })
    }
    |> result.map(unicode_extension.apply(_, keywords))
  })
}

/// Finds \`tag\` in \`supported\`, or the locale it's an alias of, dropping parts
/// from the end of \`tag\` until one matches.
fn supported_match(tag: String, supported: List(Locale)) -> Result(Locale, Nil) {
  let same = fn(locale: Locale) { key(locale) == tag }
  let alias = fn(locale: Locale) {
    case exact(tag) {
      Ok(found) -> key(locale) == key(found)
      Error(Nil) -> False
    }
  }
  case list.find(supported, same), list.find(supported, alias) {
    Ok(locale), _ | _, Ok(locale) -> Ok(locale)
    _, _ ->
      case string.split(tag, "-") |> list.reverse {
        [_, _, ..] as parts ->
          parts
          |> list.drop(1)
          |> list.reverse
          |> string.join("-")
          |> supported_match(supported)
        _ -> Error(Nil)
      }
  }
}

fn key(locale: Locale) -> String {
  glintl.locale_tag(locale) |> string.lowercase
}

fn find(tag: String) -> Result(Locale, Nil) {
  case exact(tag) {
    Ok(locale) -> Ok(locale)
    Error(Nil) ->
      case string.split(tag, "-") |> list.reverse {
        [_, _, ..] as parts ->
          parts |> list.drop(1) |> list.reverse |> string.join("-") |> find
        _ -> Error(Nil)
      }
  }
}

fn exact(tag: String) -> Result(Locale, Nil) {
  case tag {
${cases}
    _ -> Error(Nil)
  }
}
`;
}

await Promise.all(
  LOCALES.map(([name, tag]) =>
    write(`src/glintl/locale/${name}.gleam`, gleamLocaleModule(tag)),
  ),
);

await write("src/glintl/locales.gleam", gleamLocalesModule());

await write(
  "test/glintl/fixtures.gleam",
  fixtures(
    LOCALES.map(([, tag]) => [tag, byTag.get(tag)!.calendar]),
    mathFor,
    RUNTIME,
  ),
);

await write(
  "test/glintl/calendar_fixtures.gleam",
  calendarFixtures(mathFor, RUNTIME),
);

await write(
  "test/glintl/field_fixtures.gleam",
  fieldFixtures(
    LOCALES.map(([, tag]) => [tag, byTag.get(tag)!.calendar]),
    mathFor,
    RUNTIME,
  ),
);

if (!keep) {
  rmSync(CACHE, { recursive: true, force: true });
}

// The Bun Docker image has no Gleam, so formatting may have to wait.
if (Bun.which("gleam")) {
  await $`gleam format src test`.cwd(ROOT);
} else {
  console.log("Gleam isn't installed: run `gleam format src test` next.");
}

console.log(
  `Generated ${LOCALES.length} locales (${tables.locales.length} distinct, ${tables.patterns.length} patterns of ${tables.tokens.length} tokens) with ${RUNTIME}.`,
);
