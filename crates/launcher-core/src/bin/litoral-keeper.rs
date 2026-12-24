//! The keeper on its own, for tests. The app runs the same code from its own executable.

fn main() {
    if !launcher_core::keeper::host::run_if_requested() {
        eprintln!("started by the launcher only");
        std::process::exit(2);
    }
}
