"""Make store_locations match the real Marine Corps Exchange (MCX) main stores.

    uv run python -m scripts.sync_stores                   # add the MCX stores, update changed ones
    uv run python -m scripts.sync_stores --remove-others   # also remove every other store
    uv run python -m scripts.sync_stores --dry-run         # say what would change; change nothing

Stores are matched by slug, so a store keeps its ID, stock and staff when its name, address or
hours change, and running it again changes nothing. --remove-others deletes the stores not in
MCX_STORES (e.g. old demo stores) along with their stock, stock history and custom roles. It
keeps a store that still has workers or managers (reassign them in the app first) and the MCX
online store that jobs/product-monitor saves stock under. Afterwards, give new stores stock with
`uv run python -m scripts.generate_store_stock --reset --history`.

Addresses and hours are from each installation's MCCS site
(https://<installation>.usmc-mccs.org/shopping/marine-corps-exchange), December 2026. Holiday
hours aren't included. Okinawa's main exchanges are run by AAFES, not MCX, so they aren't here.
"""

import argparse
import logging
import os
import sys
from typing import NamedTuple

import psycopg

from app.core.config import get_settings

logger = logging.getLogger("app.ingest")


class McxStore(NamedTuple):
    name: str
    slug: str
    address: str
    hours: str


# The main MCX at each Marine Corps installation, east to west, then overseas.
MCX_STORES = [
    McxStore(
        "Camp Lejeune MCX",
        "camp-lejeune-mcx",
        "Bldg. 1231 Birch St., Camp Lejeune, NC 28547",
        "Mon–Sat 8 AM–8 PM · Sun 9 AM–6 PM",
    ),
    McxStore(
        "New River MCX",
        "new-river-mcx",
        "Bldg. AS-4040 Curtis Rd., MCAS New River, NC 28540",
        "Mon–Fri 7 AM–7 PM · Sat–Sun 8 AM–7 PM",
    ),
    McxStore(
        "Cherry Point MCX",
        "cherry-point-mcx",
        "Bldg. 3918 Woodside Dr., MCAS Cherry Point, NC 28533",
        "Mon–Fri 10 AM–8 PM · Sat–Sun 10 AM–6 PM",
    ),
    McxStore(
        "Beaufort MCX",
        "beaufort-mcx",
        "1283 Geiger Blvd., MCAS Beaufort, SC 29904",
        "Mon–Fri 6 AM–8 PM · Sat–Sun 9 AM–8 PM",
    ),
    McxStore(
        "Parris Island MCX",
        "parris-island-mcx",
        "Bldg. 409, 2766 Malecon Dr., MCRD Parris Island, SC 29905",
        "Mon–Fri 6 AM–8 PM · Sat 8 AM–8 PM · Sun 9 AM–8 PM",
    ),
    McxStore(
        "Albany MCX",
        "albany-mcx",
        "814 Radford Loop, MCLB Albany, GA 31704",
        "Mon–Fri 8 AM–6 PM · Sat 10 AM–6 PM · Sun 10 AM–5 PM",
    ),
    McxStore(
        "Quantico MCX",
        "quantico-mcx",
        "3500 Russell Rd., MCB Quantico, VA 22134",
        "Mon–Fri 8 AM–8:30 PM · Sat 9 AM–7:30 PM · Sun 9 AM–6 PM",
    ),
    McxStore(
        "Henderson Hall MCX",
        "henderson-hall-mcx",
        "Bldg. HH026, 1555 Southgate Rd., Arlington, VA 22214",
        "Mon–Sat 9 AM–8 PM · Sun 10 AM–6 PM",
    ),
    McxStore(
        "Yuma MCX",
        "yuma-mcx",
        "965 Quilter St., MCAS Yuma, AZ 85365",
        "Mon–Fri 7 AM–8 PM (7 PM May–Aug) · Sat–Sun 9 AM–6 PM",
    ),
    McxStore(
        "Twentynine Palms MCX",
        "twentynine-palms-mcx",
        "Bldg. 1502, 5th St., MCAGCC Twentynine Palms, CA 92278",
        "Mon–Fri 7 AM–8 PM · Sat–Sun 10 AM–6 PM",
    ),
    McxStore(
        # Barstow has no full-size MCX, only the self-service MCX24.
        "Barstow MCX24",
        "barstow-mcx24",
        "MCLB Barstow, CA 92311",
        "Open 24 hours",
    ),
    McxStore(
        "Bridgeport MCX",
        "bridgeport-mcx",
        "4044 Toiyabe St., MWTC Bridgeport, CA 93517",
        "Mon–Fri 7 AM–5 PM · Sat 10 AM–3 PM · Sun closed",
    ),
    McxStore(
        "Camp Pendleton MCX (Pacific Views)",
        "camp-pendleton-mcx",
        "Bldg. 2010, MCB Camp Pendleton, CA 92055",
        "Daily 8 AM–9 PM",
    ),
    McxStore(
        "Miramar MCX",
        "miramar-mcx",
        "Bldg. 2660, 45233 Antares Dr., MCAS Miramar, San Diego, CA 92145",
        "Mon–Sat 9 AM–7 PM · Sun 9 AM–6 PM",
    ),
    McxStore(
        "MCRD San Diego MCX",
        "mcrd-san-diego-mcx",
        "Bldg. 11, 3800 Chosin Ave., MCRD San Diego, CA 92140",
        "Mon–Fri 9 AM–7 PM · Sat 9 AM–6 PM · Sun 10 AM–5 PM",
    ),
    McxStore(
        "Kaneohe Bay MCX (Mokapu Mall)",
        "kaneohe-bay-mcx",
        "Bldg. 6109, MCB Hawaii, Kaneohe Bay, HI 96863",
        "Mon–Sat 9 AM–8 PM · Sun 9 AM–7 PM",
    ),
    McxStore(
        "Iwakuni MCX",
        "iwakuni-mcx",
        "Bldg. 445, MCAS Iwakuni, Yamaguchi, Japan",
        "Mon–Fri 9 AM–8 PM · Sat–Sun 10 AM–8 PM",
    ),
    McxStore(
        "Camp Mujuk Exchange",
        "camp-mujuk-exchange",
        "Bldg. 4002, Camp Mujuk, Pohang, Republic of Korea",
        "Mon–Fri 9 AM–6 PM · Sat–Sun closed",
    ),
]

# Kept by --remove-others even though it isn't a physical store: jobs/product-monitor saves the
# online store's stock under this slug (its STOCK_STORE setting).
KEEP_SLUGS = ["mcx-online"]


def sync(connection: psycopg.Connection, remove_others: bool = False) -> dict[str, list[str]]:
    """Add MCX_STORES that are missing and update the ones whose name, address or hours
    differ; with `remove_others`, delete every other store that has no staff. Returns the names
    of the stores added, updated, removed, and kept because they have staff. The caller
    commits."""
    added: list[str] = []
    updated: list[str] = []
    for store in MCX_STORES:
        # No row comes back when nothing changed; xmax is 0 only for a newly inserted row.
        row = connection.execute(
            """
            INSERT INTO store_locations (name, slug, address, hours)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (slug) DO UPDATE
                SET name = EXCLUDED.name, address = EXCLUDED.address, hours = EXCLUDED.hours
                WHERE (store_locations.name, store_locations.address, store_locations.hours)
                    IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.address, EXCLUDED.hours)
            RETURNING xmax = 0
            """,
            (store.name, store.slug, store.address, store.hours),
        ).fetchone()
        if row is not None:
            (added if row[0] else updated).append(store.name)

    removed: list[str] = []
    kept: list[str] = []
    if remove_others:
        known = [store.slug for store in MCX_STORES] + KEEP_SLUGS
        has_staff = "EXISTS (SELECT 1 FROM users WHERE users.store_id = store_locations.id)"
        kept = [
            name
            for (name,) in connection.execute(
                f"SELECT name FROM store_locations WHERE slug <> ALL(%s) AND {has_staff} "
                "ORDER BY id",
                (known,),
            )
        ]
        removed = [
            name
            for (name,) in connection.execute(
                f"DELETE FROM store_locations WHERE slug <> ALL(%s) AND NOT {has_staff} "
                "RETURNING name",
                (known,),
            )
        ]
    return {"added": added, "updated": updated, "removed": removed, "kept": kept}


def main(argv: list[str] | None = None, database_url: str | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--remove-others", action="store_true", help="also remove stores that aren't MCX stores"
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="say what would change, then undo it"
    )
    args = parser.parse_args(argv)

    url = database_url or os.environ.get("DATABASE_URL") or str(get_settings().database_url)
    with psycopg.connect(url, prepare_threshold=None) as connection:
        result = sync(connection, remove_others=args.remove_others)
        if args.dry_run:
            connection.rollback()
        else:
            connection.commit()

    for key in ("added", "updated", "removed"):
        if result[key]:
            verb = f"Would have {key}" if args.dry_run else key.capitalize()
            logger.info("%s %d stores: %s", verb, len(result[key]), ", ".join(result[key]))
    if result["kept"]:
        logger.warning(
            "Kept %d stores that still have staff; reassign their staff in the app, then run "
            "again: %s",
            len(result["kept"]),
            ", ".join(result["kept"]),
        )
    if not any(result.values()):
        logger.info("The stores are already up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main())
