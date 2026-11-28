mod config;
mod history;
mod jobs;
mod mcp;
mod platform;
mod preview;
mod project_tools;
mod sandbox;
mod scene;
mod security;
mod server;
mod supervisor;
mod tools;
mod tunnel;
mod ui;

use std::path::PathBuf;

use anyhow::Result;
use clap::{Parser, Subcommand};

use crate::config::load_or_create_token;
use crate::server::{run_mcp_server, ServerOptions};

#[derive(Parser)]
#[command(
    name = "easy-mcp",
    version,
    about = "Cross-platform Easy MCP server, Studio UI, supervisor, and Docker sandbox controller"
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
        #[arg(long)]
        read_only: bool,
        #[arg(long)]
        enable_shell: bool,
        #[arg(long)]
        dangerously_skip_jail: bool,
    },
    /// Launch the Easy MCP Studio web UI (default when run with no arguments)
    Ui {
        /// Do not open the browser automatically; print the URL instead
        #[arg(long)]
        no_browser: bool,
    },
    /// Run the background sandbox idle supervisor
    Supervisor,
    /// Manage the isolated Docker sandbox
    Sandbox {
        #[command(subcommand)]
        action: SandboxAction,
    },
}

#[derive(Subcommand)]
enum SandboxAction {
    /// Start the Docker sandbox and MCP server
    Start {
        #[arg(long)]
        folder: Option<String>,
    },
    /// Stop the Docker sandbox and MCP server
    Stop {
        #[arg(long)]
        keep_docker: bool,
    },
    /// Rotate the persistent MCP token
    RotateKey,
}

fn main() -> Result<()> {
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

    rt.block_on(async move {
        match cli.command {
            None => {
                platform::hide_own_console();
                ui::run_ui_server(false).await
            }
            Some(Commands::Ui { no_browser }) => {
                if !no_browser {
                    platform::hide_own_console();
                }
                ui::run_ui_server(no_browser).await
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
                read_only,
                enable_shell,
                dangerously_skip_jail,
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
                    read_only,
                    enable_shell,
                    skip_jail: dangerously_skip_jail,
                })
                .await
            }
        }
    })
}
