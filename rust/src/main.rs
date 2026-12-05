mod config;
mod harness;
mod history;
mod jobs;
mod lsp;
mod mcp;
mod mcp_hub;
mod native_ui;
mod platform;
mod preview;
mod project_tools;
mod sandbox;
mod scene;
mod security;
mod server;
mod skills;
mod supervisor;
mod tools;
mod tunnel;
mod ui;
mod updater;
mod worktree;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};

use crate::config::load_or_create_token;
use crate::server::{run_mcp_server, ServerOptions};

#[derive(Parser)]
#[command(
    name = "rebound-mcp",
    version,
    about = "Cross-platform rebound-mcp server, Studio UI, supervisor, and Docker sandbox controller"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// Start the MCP server for a project folder
    Serve {
        /// Project folder to share with the AI
        project: PathBuf,
        #[arg(long, default_value_t = 9494)]
        port: u16,
        #[arg(long)]
        token: Option<String>,
        #[arg(long)]
        rotate_token: bool,
        #[arg(long)]
        funnel: bool,
        #[arg(long)]
        cloudflare: bool,
        #[arg(long)]
        no_tunnel: bool,
        #[arg(long)]
        no_open: bool,
        /// Optional URL path segment (folder slug) for unlimited path-based Funnel/Cloudflare links
        #[arg(long)]
        path_slug: Option<String>,
        #[arg(long)]
        read_only: bool,
        #[arg(long)]
        enable_shell: bool,
        #[arg(long)]
        dangerously_skip_jail: bool,
        #[arg(long)]
        allow_private_net: bool,
        /// Isolate each MCP session in its own Git worktree under .rebound-worktrees/
        #[arg(long)]
        worktree_isolation: bool,
        /// Run shell commands inside a native Linux bubblewrap sandbox (no Docker or WSL)
        #[arg(long)]
        sandbox_bwrap: bool,
        /// Run shell commands inside a lightweight WSL2 + bubblewrap sandbox distro (Windows, no Docker Desktop)
        #[arg(long)]
        sandbox_wsl: Option<String>,
        /// Network mode for --sandbox-bwrap / --sandbox-wsl (none = --unshare-net [default], shared = host/WSL network)
        #[arg(long, alias = "sandbox-net")]
        sandbox_wsl_net: Option<String>,
        /// Tool annotation trust mode (standard | undoable | full)
        #[arg(long)]
        trust_mode: Option<String>,
    },
    /// Launch the native rebound-mcp Studio desktop window (default when run with no arguments)
    Ui {
        /// Do not open any window; print the local API URL instead
        #[arg(long)]
        no_browser: bool,
        /// Use legacy browser web UI instead of native WebView2 window
        #[arg(long)]
        web: bool,
    },
    /// Run the background sandbox idle supervisor
    Supervisor,
    /// Manage the isolated sandbox (Docker or WSL2 + bubblewrap)
    Sandbox {
        #[command(subcommand)]
        action: SandboxAction,
    },
}

#[derive(Subcommand)]
enum SandboxAction {
    /// Start the sandbox (Docker or WSL2+bwrap per bac-a-sable/config.json) and MCP server
    Start {
        #[arg(long)]
        folder: Option<String>,
    },
    /// Stop the sandbox and MCP server
    Stop {
        #[arg(long)]
        keep_docker: bool,
    },
    /// Rotate the persistent MCP token
    RotateKey,
    /// Check native Linux bubblewrap prerequisites (bwrap installed + unprivileged user namespaces)
    CheckBwrap,
    /// Check WSL2 + bubblewrap prerequisites (distro, WSL 2, interop disabled, bwrap)
    CheckWsl {
        #[arg(long)]
        distro: Option<String>,
    },
    /// Install/harden a WSL2 distro with bubblewrap and [interop] enabled=false
    SetupWsl {
        #[arg(long)]
        distro: Option<String>,
        #[arg(long)]
        base: Option<String>,
    },
}

fn main() -> Result<()> {
    updater::cleanup_old_binary();
    let cli = Cli::parse();
    // Bounded Tokio runtime: keeps memory & thread footprint minimal on high-core machines.
    let workers = match &cli.command {
        None | Some(Commands::Ui { .. }) | Some(Commands::Supervisor) => 2,
        Some(Commands::Serve { .. }) | Some(Commands::Sandbox { .. }) => 4,
    };
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .thread_name("easy-mcp")
        .enable_all()
        .build()?;

    // Native WebView window runs on the main OS thread (tao requirement), backed by Tokio in background.
    // On headless Linux (no DISPLAY / WAYLAND_DISPLAY), fall back cleanly to headless HTTP UI mode.
    let wants_native = match &cli.command {
        None => true,
        Some(Commands::Ui { no_browser, web }) => !*no_browser && !*web,
        _ => false,
    };
    let run_native = wants_native && platform::has_gui_display();
    if wants_native && !run_native {
        eprintln!("rebound-mcp: no graphical display detected (DISPLAY/WAYLAND_DISPLAY unset); starting headless Studio UI server.");
    }
    if run_native {
        platform::hide_own_console();
        let (port, token) = rt.block_on(ui::start_ui_backend_bg())?;
        return native_ui::run_native_window(rt.handle().clone(), port, token);
    }

    rt.block_on(async move {
        match cli.command {
            None => ui::run_ui_server(true).await,
            Some(Commands::Ui { no_browser, web: _ }) => {
                let headless = no_browser || !platform::has_gui_display();
                if !headless {
                    platform::hide_own_console();
                }
                ui::run_ui_server(headless).await
            }
            Some(Commands::Supervisor) => {
                tokio::spawn(async {
                    // Startup .cmd (`start /B`) exits after us: hide once its console is ours alone.
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    platform::hide_own_console();
                });
                supervisor::run_supervisor_loop().await
            }
            Some(Commands::Sandbox { action }) => match action {
                SandboxAction::Start { folder } => {
                    platform::stop_std_handle_inheritance();
                    let link = sandbox::start_sandbox(folder.as_deref()).await?;
                    println!("Sandbox started: {link}");
                    Ok(())
                }
                SandboxAction::Stop { keep_docker } => {
                    sandbox::stop_sandbox(keep_docker).await?;
                    println!("Sandbox stopped.");
                    Ok(())
                }
                SandboxAction::RotateKey => {
                    let tok = load_or_create_token(None, true);
                    println!("New MCP token generated ({} chars).", tok.len());
                    Ok(())
                }
                SandboxAction::CheckBwrap => {
                    let report = sandbox::check_linux_bwrap_sandbox().await?;
                    println!("{}", serde_json::to_string_pretty(&report)?);
                    if !report.ready {
                        std::process::exit(1);
                    }
                    Ok(())
                }
                SandboxAction::CheckWsl { distro } => {
                    let target = distro
                        .or_else(|| sandbox::load_sandbox_config().ok().map(|c| c.wsl_distro))
                        .unwrap_or_else(|| "rebound-sandbox".to_string());
                    let report = sandbox::check_wsl_sandbox(&target).await?;
                    println!("{}", serde_json::to_string_pretty(&report)?);
                    if !report.ready {
                        std::process::exit(1);
                    }
                    Ok(())
                }
                SandboxAction::SetupWsl { distro, base } => {
                    let target = distro
                        .or_else(|| sandbox::load_sandbox_config().ok().map(|c| c.wsl_distro))
                        .unwrap_or_else(|| "rebound-sandbox".to_string());
                    let report = sandbox::setup_wsl_sandbox(&target, base.as_deref()).await?;
                    println!("{}", serde_json::to_string_pretty(&report)?);
                    Ok(())
                }
            },
            Some(Commands::Serve {
                project,
                port,
                token,
                rotate_token,
                funnel,
                cloudflare,
                no_tunnel,
                no_open: _,
                path_slug,
                read_only,
                enable_shell,
                dangerously_skip_jail,
                allow_private_net,
                worktree_isolation,
                sandbox_bwrap,
                sandbox_wsl,
                sandbox_wsl_net,
                trust_mode,
            }) => {
                let tunnel_mode = if no_tunnel {
                    Some("none".to_string())
                } else if funnel {
                    Some("funnel".to_string())
                } else if cloudflare {
                    Some("cloudflare".to_string())
                } else {
                    None
                };
                run_mcp_server(ServerOptions {
                    project,
                    port,
                    token,
                    rotate_token,
                    tunnel_mode,
                    path_slug,
                    read_only,
                    enable_shell,
                    skip_jail: dangerously_skip_jail,
                    allow_private_network: allow_private_net,
                    worktree_isolation,
                    sandbox_bwrap,
                    sandbox_wsl,
                    sandbox_wsl_net,
                    trust_mode,
                })
                .await
            }
        }
    })
}
