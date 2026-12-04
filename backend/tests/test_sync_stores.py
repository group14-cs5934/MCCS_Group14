"""The real MCX store list (scripts/sync_stores.py). Database tests are skipped without
TEST_DATABASE_URL."""

import logging
import re

import psycopg

from scripts import sync_stores
from scripts.sync_stores import MCX_STORES, sync
from tests.factories import add_product, add_user


def test_store_list_fits_the_table() -> None:
    slugs = [store.slug for store in MCX_STORES]

    assert len(set(slugs)) == len(slugs)
    for store in MCX_STORES:
        assert re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", store.slug), store.slug
        assert len(store.name) <= 200 and len(store.address) <= 500 and len(store.hours) <= 200


# --- With a database ---


def add_store(connection: psycopg.Connection, name: str, slug: str) -> int:
    (store_id,) = connection.execute(
        "INSERT INTO store_locations (name, slug) VALUES (%s, %s) RETURNING id", (name, slug)
    ).fetchone()
    return store_id


def stores(connection: psycopg.Connection) -> dict[str, tuple]:
    connection.commit()
    return {
        slug: (store_id, name, address, hours)
        for store_id, slug, name, address, hours in connection.execute(
            "SELECT id, slug, name, address, hours FROM store_locations"
        )
    }


def test_adds_every_store_and_running_again_changes_nothing(connection) -> None:
    first = sync(connection)
    second = sync(connection)

    assert first["added"] == [store.name for store in MCX_STORES]
    assert second == {"added": [], "updated": [], "removed": [], "kept": []}
    assert set(stores(connection)) == {store.slug for store in MCX_STORES}


def test_an_existing_store_is_updated_in_place(connection) -> None:
    lejeune = add_store(connection, "Old Lejeune", "camp-lejeune-mcx")
    product = add_product(connection, barcode="036000291452")
    connection.execute(
        "INSERT INTO product_stock (product_id, store_id, in_stock, quantity) "
        "VALUES (%s, %s, TRUE, 5)",
        (product, lejeune),
    )

    result = sync(connection)

    assert result["updated"] == ["Camp Lejeune MCX"]
    assert "Camp Lejeune MCX" not in result["added"]
    store_id, name, address, hours = stores(connection)["camp-lejeune-mcx"]
    assert (store_id, name) == (lejeune, "Camp Lejeune MCX")  # same ID, so its stock stays
    assert address and hours
    assert connection.execute(
        "SELECT count(*) FROM product_stock WHERE store_id = %s", (lejeune,)
    ).fetchone() == (1,)


def test_remove_others_keeps_staffed_stores_and_the_online_store(connection) -> None:
    demo = add_store(connection, "MCCS Demo Store A", "mccs-demo-store-a")
    staffed = add_store(connection, "MCCS Demo Store B", "mccs-demo-store-b")
    add_store(connection, "MCX Online Store", "mcx-online")
    worker = add_user(connection)
    connection.execute(
        "UPDATE users SET role = 'staff', store_id = %s, store_role_id = "
        "(SELECT id FROM store_roles WHERE store_id = %s AND name = 'Worker') WHERE id = %s",
        (staffed, staffed, worker),
    )
    product = add_product(connection, barcode="036000291452")
    connection.execute(
        "INSERT INTO product_stock (product_id, store_id, in_stock, quantity) "
        "VALUES (%s, %s, TRUE, 5)",
        (product, demo),
    )

    result = sync(connection, remove_others=True)

    assert result["removed"] == ["MCCS Demo Store A"]
    assert result["kept"] == ["MCCS Demo Store B"]
    assert {"mccs-demo-store-b", "mcx-online"} <= set(stores(connection))
    assert "mccs-demo-store-a" not in stores(connection)
    assert connection.execute(
        "SELECT count(*) FROM product_stock WHERE store_id = %s", (demo,)
    ).fetchone() == (0,)


def test_without_remove_others_other_stores_stay(connection) -> None:
    add_store(connection, "MCCS Demo Store A", "mccs-demo-store-a")

    result = sync(connection)

    assert result["removed"] == []
    assert "mccs-demo-store-a" in stores(connection)


def test_dry_run_changes_nothing(db_url, connection, caplog) -> None:
    add_store(connection, "MCCS Demo Store A", "mccs-demo-store-a")
    connection.commit()

    with caplog.at_level(logging.INFO, logger="app.ingest"):
        assert sync_stores.main(["--remove-others", "--dry-run"], database_url=db_url) == 0

    assert f"Would have added {len(MCX_STORES)} stores" in caplog.text
    assert "Would have removed 1 stores: MCCS Demo Store A" in caplog.text
    assert set(stores(connection)) == {"mccs-demo-store-a"}


def test_command_applies_the_changes(db_url, connection, caplog) -> None:
    with caplog.at_level(logging.INFO, logger="app.ingest"):
        assert sync_stores.main([], database_url=db_url) == 0
        assert sync_stores.main([], database_url=db_url) == 0

    assert f"Added {len(MCX_STORES)} stores" in caplog.text
    assert "The stores are already up to date" in caplog.text
    assert len(stores(connection)) == len(MCX_STORES)
