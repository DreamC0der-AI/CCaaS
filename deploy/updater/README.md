# The updater: a server that takes its releases by itself

A small program on the server (`ccaas-updater`, Python's standard library only) asks each
program's git repository once a minute for a newer release and puts it in place. Nothing
connects to the server for it, and CCaaS has no power over Docker: a CCaaS token that
leaks cannot change a program.

A release is a **signed tag**. A tag without a signature on the server's list is ignored,
so being able to push to the repository is not enough to change the server.

## What happens to a release

1. The signature is checked, and that the tag is the one it says it is.
2. The image is built from the source, or pulled. A pulled image must be made from the signed commit.
3. **Trial**: the new version starts on a copy of the database, without network and keys. If it does not, nothing was changed.
4. It waits until no request of the application is running in CCaaS, and looks again each minute.
5. **Backup**: the database, the application file and `.env`. For CCaaS itself, a CCaaS backup.
6. **Switch**: the application file first (with the requests the old version still makes), then the program, then the file as it is in the release. CCaaS reads the file again without a restart.
7. **Check**: the right image, Docker's health check, and the program's own answers. When one fails within two minutes, the program and the application file go back together.

Data is never put back by itself: what users wrote meanwhile would be lost. When the old
version cannot run on the data either, the state is `needs_person`, and the log names the backup.

The compose file, `.env` and the rights of the container stay as they are on the server.
A change to them in a repository does nothing until someone makes it on the server.

## Setting it up

1. Make the signing key on the machine you release from, never on the server:

   ```bash
   ssh-keygen -t ed25519 -N "" -C "releases" -f ~/.config/ccaas/release_key
   ```

2. On the server, in `/etc/ccaas-updater`: `config.json` (from `config.example.json`);
   `allowed_signers` with one line, `release namespaces="git" ` and then the public key;
   `known_hosts` with [GitHub's keys](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints).
3. For a private repository, make a key on the server and add its public half to the
   repository as a deploy key, read only.
4. Each program's compose file takes its image from a variable, for example
   `image: ${MYAPP_IMAGE:-myapp:latest}`. The updater writes that one line of `.env`.
5. Copy this folder to the server, run `./install.sh`, then one round by hand, then switch the timer on.

The updater does not update itself: copy the folder and run `install.sh` again.

| Setting of a program | |
| --- | --- |
| `repo`, `key`, `tags` | where from; the deploy key, if private; what its tags start with. The prefix must be the program's own, except for programs of one repository |
| `image`, `image_var` | the image's name without a version, and its variable in `.env` |
| `build` | the folder to build. Without it the image is pulled |
| `project_dir`, `service` | the compose folder and service on the server |
| `database`, `ccaas_backup` | the SQLite file on the host to back up; `ccaas_backup` for CCaaS itself |
| `app_file` | the application file in the repository, and where CCaaS reads it |
| `wait_for` | the applications that must have nothing running; `"*"` for all |
| `app_file.set` | fields of the application file that are different here, for a second copy of a program: `{ "name": "myapp-stage", "domain": ["myapp-stage"] }` |
| `tried_on` | another entry of the same repository (a trial site) that must have run this version, from the same commit, before, and not been taken back there. Its image is used again, not built again. Until then the release waits (`not_tried_on_…`) |
| `after` | a program that must run the same version first |
| `trial`, `checks` | asked from inside the container, which must have `node`. `$version` stands for the release's version |

## A trial site

A second entry with the same `repo` puts releases on a trial site first: its own tags
(`myapp-stage-`), folder, container, database and application in CCaaS (`app_file.set`,
its own key and daily cap). Give the live entry `"tried_on": "myapp-stage"`. Then signing
`myapp-stage-1.5.0` changes only the trial site, and signing `myapp-1.5.0` on the same commit
puts that very image live. A live release that was never on the trial site waits.
The trial site needs a database before its first release: start it once by hand.

## Every day

| On the server | |
| --- | --- |
| `ccaas-updater status` | what runs, the last versions, the last backup |
| `journalctl -u ccaas-updater -n 100` | what happened, with the reasons |
| `ccaas-updater rollback <app>` | back to the version before the last update |
| `ccaas-updater retry <app>` | try a failed release again |
| `ccaas-updater pause <app>`, `resume <app>` | hold releases back while you work on the server |

The status file (`status_file`) holds names, versions and steps only, so a web server may
show it. Its states: `ok`, `preparing`, `waiting`, `updating`, `went_back`, `refused`
(stopped before anything was changed), `paused`, `needs_person`.

It keeps the last 3 versions and 10 backups of each program, on the same disk: copy
backups off the machine now and then.

`scripts/updater-test.py` rehearses all of this with real Docker and signatures.
