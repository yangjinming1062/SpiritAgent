use serde::Serialize;
use std::io::{self, Write};

struct SnapshotBytes(Vec<u8>);

impl Write for SnapshotBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > (2 * 1024 * 1024 - 1) - self.0.len() {
            return Err(io::Error::other("snapshot exceeds 2 MiB"));
        }
        self.0.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(super) fn encode(snapshot: &impl Serialize) -> serde_json::Result<Vec<u8>> {
    let mut output = SnapshotBytes(Vec::new());
    serde_json::to_writer(&mut output, snapshot)?;
    Ok(output.0)
}

pub(super) fn reply(id: u32, result: &impl Serialize) -> serde_json::Result<Vec<u8>> {
    #[derive(Serialize)]
    struct Reply<T> {
        id: u32,
        ok: bool,
        result: T,
    }

    encode(&Reply {
        id,
        ok: true,
        result,
    })
}
