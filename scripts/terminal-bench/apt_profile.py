"""One signed Ubuntu snapshot for both benchmark agent installers."""
APT_SNAPSHOT = "20261126T060000Z"
APT_OPTIONS = ("-o Acquire::Retries=2 -o Acquire::By-Hash=force "
               "-o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30")
# Retrying transport/index publication failures is setup, never a model/task retry.
APT_UPDATE = (
    "for apt_attempt in 1 2 3; do "
    f"if apt-get {APT_OPTIONS} -o APT::Update::Error-Mode=any update -qq --snapshot {APT_SNAPSHOT}; then break; fi; "
    "if [ \"$apt_attempt\" -eq 3 ]; then exit 1; fi; sleep 5; done && "
)
APT_INSTALL = f"DEBIAN_FRONTEND=noninteractive apt-get {APT_OPTIONS} install -y --snapshot {APT_SNAPSHOT} --no-install-recommends "

# Public CA roots from the unchanged git-leak task image, not a host trust store.
CA_BUNDLE_SHA256 = "6d84ab71cb726c0641b0af84303c316e3fa50db941dc8507d09045eb2fa5d238"


async def bootstrap_ca(agent, environment, bundle):
    """Bootstrap HTTPS only in minimal images without an existing CA bundle."""
    if bundle is None:
        return None
    import hashlib
    actual = hashlib.sha256(bundle.read_bytes()).hexdigest()
    if actual != CA_BUNDLE_SHA256:
        raise ValueError("Ubuntu bootstrap CA bundle SHA-256 mismatch")
    await environment.upload_file(bundle, "/installed-agent/ubuntu-bootstrap-ca.crt")
    await agent.exec_as_root(environment, command=(
        f"echo '{actual}  /installed-agent/ubuntu-bootstrap-ca.crt' | sha256sum -c - && "
        "if [ ! -s /etc/ssl/certs/ca-certificates.crt ]; then "
        "mkdir -p /etc/ssl/certs && "
        "cp /installed-agent/ubuntu-bootstrap-ca.crt /etc/ssl/certs/ca-certificates.crt && "
        "chmod 644 /etc/ssl/certs/ca-certificates.crt; fi"
    ))
    return actual
