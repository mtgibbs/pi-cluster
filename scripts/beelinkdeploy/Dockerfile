# beelink-deploy-runner — build context is the repo root: docker build -f scripts/beelinkdeploy/Dockerfile .
# git + openssh-client + jq + curl + flock (util-linux) + ansible-core 2.22 on Python 3.13, collections baked.
# Built by .github/workflows/build-beelink-deploy-runner.yml, same shape as agent-runner (VERSION file, GHCR,
# multi-arch for the Pi 5s). Why an image and not a ConfigMap script: the runner needs ansible + collections
# that no stock image has, so an image is unavoidable; with one, the script ships TESTED alongside it.
# Policy (who may deploy, class map, host key) stays in the Flux-reviewed ConfigMap, never in here.
FROM python:3.13-slim-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client jq curl util-linux tzdata ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY scripts/beelinkdeploy/requirements-runner.txt scripts/beelinkdeploy/requirements.yml /tmp/build/
RUN pip install --no-cache-dir -r /tmp/build/requirements-runner.txt \
 && ansible-galaxy collection install -r /tmp/build/requirements.yml -p /opt/ansible/collections \
 && rm -rf /tmp/build /root/.ansible

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 ANSIBLE_COLLECTIONS_PATH=/opt/ansible/collections

COPY scripts/beelinkdeploy/deploy-runner.sh /usr/local/bin/deploy-runner.sh
COPY scripts/beelinkdeploy/askpass.sh scripts/beelinkdeploy/scrub.py /usr/local/lib/beelink-deploy/
RUN chmod 0755 /usr/local/bin/deploy-runner.sh /usr/local/lib/beelink-deploy/askpass.sh

# ssh/git refuse to run for a uid with no passwd entry ("No user exists for uid 10001") — give the pod uid one.
RUN useradd --uid 10001 --no-create-home --home-dir /work --shell /usr/sbin/nologin runner \
 && mkdir -p /work && chown 10001:10001 /work

# Read-only root filesystem in the pod: HOME, the checkout, state and /tmp are all mounted volumes.
USER 10001:10001
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/deploy-runner.sh"]
