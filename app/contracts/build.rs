use std::{collections::BTreeMap, env, fs, path::PathBuf};

// The renderer already uses a const map for its typed operation arguments.
// Compile only its literal data into the SDK. No Node or UI build is required.
fn main() {
    println!("cargo:rerun-if-changed=commands.ts");
    let source = fs::read_to_string("commands.ts").expect("read public operation catalog");
    let (_, body) = source
        .split_once("export const routes = {")
        .expect("routes declaration");
    let (body, _) = body.split_once("} as const;").expect("end of routes");
    let entries = body.trim_end().trim_end_matches(',');
    let routes: BTreeMap<String, String> = serde_json::from_str(&format!("{{{entries}}}"))
        .expect("routes must contain literal JSON string pairs");
    let mut catalog = String::from("pub const OPERATIONS: &[(&str, &str, &str)] = &[\n");
    for (operation, address) in routes {
        let (method, path) = address.split_once(' ').expect("HTTP method and path");
        assert!(matches!(
            method,
            "GET" | "PUT" | "POST" | "DELETE" | "PATCH"
        ));
        assert!(path.starts_with("/api/"));
        catalog.push_str(&format!("({operation:?},{method:?},{path:?}),\n"));
    }
    catalog.push_str("];\n");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("catalog.rs"), catalog).expect("write operation catalog");
}
