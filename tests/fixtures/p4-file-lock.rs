use std::{fs::OpenOptions, os::windows::fs::OpenOptionsExt, time::Duration};
fn main() {
    let path = std::env::args_os().nth(1).unwrap();
    let _file = OpenOptions::new().read(true).share_mode(1).open(path).unwrap();
    println!("locked");
    std::thread::sleep(Duration::from_secs(30));
}
