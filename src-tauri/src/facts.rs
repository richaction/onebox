//! What the reader decided, each with the time of the decision: that a feed is subscribed to or not any more, what it
//! is called, that a post was read. The later decision counts, so several computers that exchange their facts come to
//! the same ones, in whatever order and however often they do. How the facts travel does not matter: in a backup,
//! through a cloud drive or over a server.
use rusqlite::{params, Connection, OptionalExtension, Result};
use serde::{Deserialize, Serialize};

const DAY: i64 = 86_400_000;

/// `kind`, `id` and `field` name what was decided. Something from before there were facts has the time 0.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Fact(pub String, pub String, pub String, pub i64, pub String);

/// Says whether the table is new, so that what is there already can be taken in.
pub(crate) fn initialize(db: &Connection) -> Result<bool> {
    if db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='facts'")?.exists([])? { return Ok(false) }
    db.execute_batch("CREATE TABLE facts(kind TEXT NOT NULL, id TEXT NOT NULL, field TEXT NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(kind,id,field)) WITHOUT ROWID; CREATE INDEX facts_at ON facts(at);")?;
    Ok(true)
}

#[cfg(test)]
thread_local!(pub(crate) static TEST_CLOCK: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) });

fn system() -> i64 {
    #[cfg(test)]
    if let Some(at) = TEST_CLOCK.get() { return at }
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64)
}

/// The time for a decision made now. It is later than every other one known here, even if a clock is wrong: whoever
/// decides something has seen what was decided before.
pub(crate) fn now(db: &Connection) -> Result<i64> {
    let last = db.query_row("SELECT max(at) FROM facts", [], |r| r.get::<_, Option<i64>>(0))?.unwrap_or(0);
    Ok(system().max(last + 1))
}

pub(crate) fn set(db: &Connection, kind: &str, id: &str, field: &str, at: i64, value: &str) -> Result<()> {
    db.prepare_cached("INSERT OR REPLACE INTO facts VALUES(?,?,?,?,?)")?.execute(params![kind, id, field, at, value])?;
    Ok(())
}

pub(crate) fn get(db: &Connection, kind: &str, id: &str, field: &str) -> Result<Option<String>> {
    db.prepare_cached("SELECT value FROM facts WHERE kind=? AND id=? AND field=?")?.query_row([kind, id, field], |r| r.get(0)).optional()
}

pub(crate) fn all(db: &Connection) -> Result<Vec<Fact>> {
    db.prepare("SELECT kind,id,field,at,value FROM facts ORDER BY kind,id,field")?
        .query_map([], |r| Ok(Fact(r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?.collect()
}

/// Values of one kind and field, by what they are about.
pub(crate) fn values(db: &Connection, kind: &str, field: &str) -> Result<std::collections::BTreeMap<String, String>> {
    db.prepare("SELECT id,value FROM facts WHERE kind=? AND field=?")?.query_map([kind, field], |r| Ok((r.get(0)?, r.get(1)?)))?.collect()
}

/// Whether facts from elsewhere can be what they claim to be.
pub(crate) fn valid(facts: &[Fact]) -> bool {
    // A clock may be wrong, but a time far ahead would leave no room for later decisions.
    let most = system() + 3650 * DAY;
    facts.iter().all(|Fact(kind, id, field, at, value)| kind.len() <= 20 && id.len() <= 4000 && field.len() <= 8000 && value.len() <= 1_000_000 && (0..most).contains(at))
}

/// Takes over what was decided later. Of two decisions at the same time every computer picks the same one. Says how many
/// are new here.
pub(crate) fn merge(db: &Connection, facts: &[Fact]) -> Result<usize> {
    let mut changed = 0;
    for Fact(kind, id, field, at, value) in facts {
        changed += db.prepare_cached("INSERT INTO facts VALUES(?,?,?,?,?) ON CONFLICT(kind,id,field) DO UPDATE SET at=excluded.at,value=excluded.value
            WHERE excluded.at>facts.at OR (excluded.at=facts.at AND excluded.value>facts.value)")?.execute(params![kind, id, field, at, value])?;
    }
    Ok(changed)
}

/// Lets go of what was decided about posts that are long gone.
pub(crate) fn forget_posts(db: &Connection) -> Result<()> {
    db.execute("DELETE FROM facts WHERE kind='post' AND at<? AND NOT EXISTS(SELECT 1 FROM reader_posts p WHERE p.source=facts.id AND p.key=substr(facts.field,3))", [system() - 90 * DAY])?;
    Ok(())
}
