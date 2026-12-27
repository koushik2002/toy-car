# Backups and restore

Orders, invoices, refunds and stock history exist only in the PostgreSQL database. This page is
the minimum routine that must be in place before the shop takes real payments.

## 1. Before launch

1. **Turn on the host's automatic backups** for the production database, with point-in-time
   recovery if the plan offers it. Check the retention period and write it below.
2. **Keep a second, off-site copy every night.** A copy at the same provider does not protect
   against an account problem or an accidental deletion of the whole project. Store a nightly
   `pg_dump` in a separate account (for example a private Cloudflare R2 bucket the shop owns):

   ```sh
   pg_dump --format=custom --no-owner --file "tinykars-$(date +%F).dump" "$DATABASE_URL"
   ```

   Keep at least 30 daily copies. The dump contains customer names, addresses and phone numbers:
   the bucket must be private and its keys held only by the owner and the developer.

3. **Run the restore drill** (below) once against production before launch, and record the
   result in the log at the end of this page.

## 2. Restore drill (every quarter, and after any database change)

The drill copies the live database into a separate, empty database and proves the copy is
complete. It only reads production.

```sh
SOURCE_DATABASE_URL="<production URL>" \
RESTORE_DATABASE_URL="<an empty scratch database>" \
npm run db:restore-drill
```

It passes only when:

- every order, invoice, refund, ledger, stock and audit row count matches the source;
- the restored copy accepts the app's migrations unchanged and the API reports ready;
- issued invoices are still protected from editing.

Delete the scratch database afterwards; it holds real customer data.

## 3. If the database is lost or damaged

1. Put the site into maintenance (`maintenance/`) so no new orders or bills are taken.
2. Restore the newest good backup into a **new** database (host point-in-time restore, or
   `pg_restore --no-owner --dbname "<new database URL>" <file>.dump`).
3. Run the drill against the new database to confirm it is complete.
4. Point `DATABASE_URL` at the new database and start the API. It applies any newer migrations
   on start-up.
5. Orders paid between the backup and the failure exist only in Razorpay. Reconcile them from
   the Razorpay dashboard; late webhooks appear under **Loyalty & refunds → Payments needing
   review**.

## Drill log

| Date | Run by | Source | Rows matched | Result |
| ---- | ------ | ------ | ------------ | ------ |
|      |        |        |              |        |
