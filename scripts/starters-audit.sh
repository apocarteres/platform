#!/usr/bin/env bash
set -euo pipefail

# REQ-DEPS-011, REQ-DEPS-012
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="0.0.0-audit-$$"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/starters-audit.XXXXXX")"
INSTALLED="$HOME/.m2/repository/io/github/apocarteres/platform"

cleanup() {
  rm -rf "$WORK" "${INSTALLED:?}"/*/"$VERSION"
}
trap cleanup EXIT

starters="$(sed -n 's|.*<artifactId>\(platform-[a-z0-9-]*\)</artifactId>.*|\1|p' "$ROOT_DIR/platform-bom/pom.xml" \
  | grep -v -x -e platform-bom -e platform-arch-rules)"

mkdir -p "$WORK/core" "$WORK/service"
# REQ-RELEASE-051
(cd "$ROOT_DIR" && git ls-files -z --cached --others --exclude-standard -- pom.xml mvnw .mvn 'platform-*' \
  | tar -cf - --null -T -) | tar -xf - -C "$WORK/core"

"$WORK/core/mvnw" -f "$WORK/core/pom.xml" --batch-mode --no-transfer-progress -q \
  -Drevision="$VERSION" -Dmaven.test.skip=true install

{
  cat <<POM
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <parent>
    <groupId>io.github.apocarteres.platform</groupId>
    <artifactId>platform-service-parent</artifactId>
    <version>$VERSION</version>
    <relativePath/>
  </parent>
  <groupId>example.test</groupId>
  <artifactId>service</artifactId>
  <version>1.0</version>
  <dependencies>
POM
  for artifact in $starters; do
    printf '    <dependency><groupId>io.github.apocarteres.platform</groupId><artifactId>%s</artifactId></dependency>\n' "$artifact"
  done
  cat <<'POM'
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
    <dependency><groupId>org.postgresql</groupId><artifactId>postgresql</artifactId><scope>runtime</scope></dependency>
  </dependencies>
  <build>
    <plugins>
      <plugin>
        <groupId>org.springframework.boot</groupId>
        <artifactId>spring-boot-maven-plugin</artifactId>
        <configuration><mainClass>example.Main</mainClass></configuration>
      </plugin>
    </plugins>
  </build>
</project>
POM
} > "$WORK/service/pom.xml"

[ ! -f "$ROOT_DIR/.grype.yaml" ] || cp "$ROOT_DIR/.grype.yaml" "$WORK/service/"

"$WORK/core/mvnw" -f "$WORK/service/pom.xml" --batch-mode --no-transfer-progress -q package

node "$ROOT_DIR/packages/project-conventions/bin/conventions.mjs" dependency-audit --root "$WORK/service" --maven "$WORK/core/mvnw"
