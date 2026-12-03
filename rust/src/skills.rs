use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};

use crate::config::{current_rules_for_project, display_path, expand_env_vars, user_home, RulesConfig};
use crate::security::{is_path_blocked_by_rules, is_secret_rel_path};

#[derive(Debug, Clone)]
pub struct SkillInfo {
    pub name: String,
    pub aliases: Vec<String>,
    pub description: String,
    pub source: String,
    pub dir: PathBuf,
    pub file: PathBuf,
}

pub fn parse_skill_frontmatter(raw: &str, fallback_name: &str) -> (String, String) {
    let mut name = String::new();
    let mut desc = String::new();
    let norm = raw.replace("\r\n", "\n");
    let mut body = norm.as_str();

    if let Some(rest) = norm.strip_prefix("---\n") {
        if let Some(end) = rest.find("\n---") {
            let fm = &rest[..end];
            body = &rest[end + 4..];
            for line in fm.lines() {
                if let Some(v) = line.strip_prefix("name:") {
                    name = unquote_yaml(v);
                } else if let Some(v) = line.strip_prefix("description:") {
                    desc = unquote_yaml(v);
                }
            }
        }
    }
    if name.is_empty() {
        name = fallback_name.to_string();
    }
    if desc.is_empty() {
        for line in body.lines() {
            let t = line.trim();
            if t.is_empty() || t.starts_with('#') || t.starts_with("<!--") {
                continue;
            }
            desc = t.chars().take(180).collect();
            break;
        }
    }
    (name, desc)
}

fn unquote_yaml(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2
        && ((t.starts_with('"') && t.ends_with('"')) || (t.starts_with('\'') && t.ends_with('\'')))
    {
        return t[1..t.len() - 1].trim().to_string();
    }
    t.to_string()
}

fn collect_from_dir(
    dir: &Path,
    source: &str,
    namespace: Option<&str>,
    rules: &RulesConfig,
    seen_keys: &mut HashSet<String>,
    out: &mut Vec<SkillInfo>,
) {
    if !dir.is_dir() {
        return;
    }
    let dir_str = display_path(dir);
    if is_path_blocked_by_rules(rules, &dir_str, dir) {
        return;
    }

    // Direct skill folder (dir/SKILL.md)
    let direct_file = dir.join("SKILL.md");
    if direct_file.is_file() {
        if let Some(fname) = dir.file_name().and_then(|s| s.to_str()) {
            add_skill_file(dir, &direct_file, fname, source, namespace, rules, seen_keys, out);
        }
    }

    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    subdirs.sort();

    for sub in subdirs {
        let Some(folder_name) = sub.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if folder_name.starts_with('.') || is_secret_rel_path(folder_name) {
            continue;
        }
        let skill_file = sub.join("SKILL.md");
        if skill_file.is_file() {
            add_skill_file(
                &sub,
                &skill_file,
                folder_name,
                source,
                namespace,
                rules,
                seen_keys,
                out,
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn add_skill_file(
    skill_dir: &Path,
    skill_file: &Path,
    fallback_name: &str,
    source: &str,
    namespace: Option<&str>,
    rules: &RulesConfig,
    seen_keys: &mut HashSet<String>,
    out: &mut Vec<SkillInfo>,
) {
    let fstr = display_path(skill_file);
    if is_path_blocked_by_rules(rules, fallback_name, skill_dir) || is_path_blocked_by_rules(rules, &fstr, skill_file) {
        return;
    }
    let Ok(raw) = fs::read_to_string(skill_file) else {
        return;
    };
    let (name, description) = parse_skill_frontmatter(&raw, fallback_name);
    let key = name.to_ascii_lowercase();
    let mut aliases = Vec::new();
    if let Some(ns) = namespace {
        if !ns.is_empty() {
            aliases.push(format!("{ns}:{name}"));
        }
    }
    if fallback_name.to_ascii_lowercase() != key {
        aliases.push(fallback_name.to_string());
    }
    if !seen_keys.insert(key) {
        // Still allow explicit plugin:name access if shadowed
        if let Some(ns) = namespace {
            let namespaced = format!("{ns}:{name}");
            let ns_key = namespaced.to_ascii_lowercase();
            if seen_keys.insert(ns_key) {
                out.push(SkillInfo {
                    name: namespaced,
                    aliases,
                    description,
                    source: source.to_string(),
                    dir: skill_dir.to_path_buf(),
                    file: skill_file.to_path_buf(),
                });
            }
        }
        return;
    }
    out.push(SkillInfo {
        name,
        aliases,
        description,
        source: source.to_string(),
        dir: skill_dir.to_path_buf(),
        file: skill_file.to_path_buf(),
    });
}

pub fn discover_skills(
    project_root: &Path,
    read_only_folders: &HashMap<String, PathBuf>,
) -> Vec<SkillInfo> {
    let rules = current_rules_for_project(project_root);
    let mut out = Vec::new();
    let mut seen_keys = HashSet::new();
    let mut seen_dirs = HashSet::new();

    let mut scan = |dir: PathBuf, source: &str, ns: Option<&str>| {
        let canon = fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        if !seen_dirs.insert(canon) {
            return;
        }
        collect_from_dir(&dir, source, ns, &rules, &mut seen_keys, &mut out);
    };

    // 1. Project skills (highest priority)
    scan(project_root.join(".claude").join("skills"), "project", None);
    scan(project_root.join(".agents").join("skills"), "project", None);

    // 2. User-configured skill directories in rules.skillDirs
    for raw_dir in &rules.skill_dirs {
        let expanded = expand_env_vars(raw_dir);
        scan(PathBuf::from(expanded), "config", None);
    }

    if !rules.auto_discover_skills {
        return out;
    }

    // 3. Read-only lent folders (e.g. @competences)
    let mut lent_names: Vec<&String> = read_only_folders.keys().collect();
    lent_names.sort();
    for name in lent_names {
        if let Some(dir) = read_only_folders.get(name) {
            scan(dir.clone(), &format!("@{name}"), None);
        }
    }

    // 4. Standard global skill directories
    let home = user_home();
    scan(home.join(".claude").join("skills"), "global", None);
    scan(home.join(".agents").join("skills"), "global", None);
    scan(home.join(".gemini").join("config").join("skills"), "global", None);

    let plugins_dir = home.join(".gemini").join("config").join("plugins");
    if let Ok(entries) = fs::read_dir(&plugins_dir) {
        let mut pdirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        pdirs.sort();
        for pdir in pdirs {
            let ns = pdir.file_name().and_then(|s| s.to_str()).unwrap_or("");
            let sdir = pdir.join("skills");
            if sdir.is_dir() {
                scan(sdir, &format!("plugin:{ns}"), Some(ns));
            }
        }
    }
    scan(home.join(".codex").join("skills"), "global", None);

    out
}

pub fn resolve_skill<'a>(skills: &'a [SkillInfo], query: &str) -> Result<&'a SkillInfo> {
    let q = query.trim().trim_start_matches('/').trim();
    if q.is_empty() {
        bail!("Skill name is required (call list_skills to see available skills)");
    }
    let ql = q.to_ascii_lowercase();

    // Exact match on primary name or alias
    if let Some(s) = skills
        .iter()
        .find(|s| s.name.eq_ignore_ascii_case(&ql) || s.aliases.iter().any(|a| a.eq_ignore_ascii_case(&ql)))
    {
        return Ok(s);
    }

    // Namespace fallback: "plugin:skill" -> "skill", or "skill" -> "plugin:skill"
    if let Some((_, short)) = ql.split_once(':') {
        if let Some(s) = skills.iter().find(|s| s.name.eq_ignore_ascii_case(short)) {
            return Ok(s);
        }
    } else if let Some(s) = skills
        .iter()
        .find(|s| s.name.to_ascii_lowercase().ends_with(&format!(":{ql}")))
    {
        return Ok(s);
    }

    let suggestions: Vec<String> = skills
        .iter()
        .filter(|s| {
            let nl = s.name.to_ascii_lowercase();
            nl.contains(&ql) || ql.contains(&nl)
        })
        .take(5)
        .map(|s| format!("/{}", s.name))
        .collect();
    if suggestions.is_empty() {
        bail!("Unknown skill '/{q}'. Call list_skills to see available skills.");
    }
    bail!(
        "Unknown skill '/{q}'. Similar skills: {}. Call list_skills for the full list.",
        suggestions.join(", ")
    );
}

pub fn load_skill_text(skill: &SkillInfo, args: &str) -> Result<String> {
    let content = fs::read_to_string(&skill.file)
        .with_context(|| format!("Failed to read skill {}", skill.name))?;
    let mut extras = Vec::new();
    for sub in ["scripts", "references", "examples", "resources"] {
        let p = skill.dir.join(sub);
        if let Ok(rd) = fs::read_dir(&p) {
            for ent in rd.flatten() {
                if let Some(n) = ent.file_name().to_str() {
                    if !is_secret_rel_path(n) {
                        extras.push(format!("{sub}/{n}"));
                    }
                }
            }
        }
    }
    extras.sort();
    extras.truncate(30);

    let mut out = format!("Skill: /{} ({})\nPath: {}", skill.name, skill.source, display_path(&skill.dir).replace('\\', "/"));
    if !extras.is_empty() {
        out.push_str(&format!("\nFiles: {}", extras.join(", ")));
    }
    let trimmed_args = args.trim();
    if !trimmed_args.is_empty() {
        out.push_str(&format!("\nArguments: {trimmed_args}"));
    }
    out.push_str("\n\n");
    out.push_str(&content);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmatter_and_resolution() {
        let md = "---\nname: my-skill\ndescription: \"Do something cool\"\n---\n\n# Body\nHello";
        let (n, d) = parse_skill_frontmatter(md, "fallback");
        assert_eq!(n, "my-skill");
        assert_eq!(d, "Do something cool");

        let skills = vec![
            SkillInfo {
                name: "my-skill".into(),
                aliases: vec![],
                description: d,
                source: "project".into(),
                dir: PathBuf::from("."),
                file: PathBuf::from("SKILL.md"),
            },
            SkillInfo {
                name: "code-review".into(),
                aliases: vec!["supermatt:code-review".into()],
                description: "Review".into(),
                source: "plugin:supermatt".into(),
                dir: PathBuf::from("."),
                file: PathBuf::from("SKILL.md"),
            },
        ];

        assert_eq!(resolve_skill(&skills, "/my-skill").unwrap().name, "my-skill");
        assert_eq!(resolve_skill(&skills, "MY-SKILL").unwrap().name, "my-skill");
        assert_eq!(resolve_skill(&skills, "/supermatt:code-review").unwrap().name, "code-review");
        assert!(resolve_skill(&skills, "/missing-skill").is_err());
    }
}
