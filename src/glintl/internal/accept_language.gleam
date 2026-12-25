//// Reads `Accept-Language` headers like `"fr-CH, fr;q=0.9, en;q=0.8"`.

import gleam/float
import gleam/int
import gleam/list
import gleam/pair
import gleam/string

/// Tags without a `q` get the highest weight.
const highest = 1.0

/// Returns the header's tags, most wanted first. It skips `*` and tags whose
/// weight isn't a number above 0 and up to 1.
pub fn tags(header: String) -> List(String) {
  header
  |> string.split(",")
  |> list.filter_map(weighted)
  |> list.sort(fn(a, b) { float.compare(b.1, a.1) })
  |> list.map(pair.first)
}

fn weighted(item: String) -> Result(#(String, Float), Nil) {
  let #(tag, parameters) = case string.split(item, ";") {
    [tag, ..parameters] -> #(string.trim(tag), parameters)
    [] -> #("", [])
  }
  case tag, weight(parameters) {
    "", _ | "*", _ -> Error(Nil)
    _, Ok(q) if q >. 0.0 -> Ok(#(tag, q))
    _, _ -> Error(Nil)
  }
}

fn weight(parameters: List(String)) -> Result(Float, Nil) {
  case parameters {
    [] -> Ok(highest)
    [parameter, ..rest] ->
      case string.trim(parameter) |> string.lowercase {
        "q=" <> q -> parse_weight(q)
        _ -> weight(rest)
      }
  }
}

fn parse_weight(text: String) -> Result(Float, Nil) {
  case float.parse(text), int.parse(text) {
    Ok(q), _ if q >=. 0.0 && q <=. highest -> Ok(q)
    _, Ok(0) -> Ok(0.0)
    _, Ok(1) -> Ok(1.0)
    _, _ -> Error(Nil)
  }
}
