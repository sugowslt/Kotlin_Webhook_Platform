# 느린 수신처가 정상 수신처의 전달에 주는 영향 측정

이 실험은 정상 수신처 B의 이벤트 접수부터 첫 HTTP 요청 도착까지 걸린 시간을 측정합니다. 같은 Worker 한 개에서 A의 응답이 즉시 돌아오는 경우와 400ms 지연되는 경우를 비교합니다. 각 회차에서 A 12건과 B 6건을 끝까지 확인합니다.

변경 후 Worker는 HTTP를 보내기 직전에 한 건만 선점하고, 작업이 준비된 구독을 돌아가며 처리합니다. `hook-relay.worker.batch-size`는 한 폴링에서 처리할 최대 건수입니다.

## 전후 비교

1. 변경 전과 변경 후 소스에서 각각 `bootJar`를 빌드합니다. 변경 전 기준 커밋은 `ba440544`입니다. 각 JAR를 다른 경로에 보관합니다.
2. 실험 전용 PostgreSQL을 시작합니다. 실행할 때마다 새 이름과 볼륨을 사용합니다. 명령 예시는 PowerShell 기준입니다.

   ```powershell
   $name = "hook-relay-isolation-$([guid]::NewGuid().ToString('N').Substring(0,8))"
   docker run -d --name $name -p 127.0.0.1:15432:5432 `
       -e POSTGRES_DB=hook_relay -e POSTGRES_USER=hook_relay -e POSTGRES_PASSWORD=hook_relay `
       --mount "type=volume,source=$name-data,target=/var/lib/postgresql/data" postgres:17-alpine
   docker exec $name pg_isready -U hook_relay -d hook_relay
   ```

3. `pg_isready`가 연결을 받을 수 있다고 표시하면 저장소 루트에서 아래 명령을 실행합니다. 먼저 `$baselineJar`와 `$candidateJar`에 1단계에서 보관한 JAR 경로를 지정합니다. Java 17과 Node.js, Python이 필요합니다. 앱과 수신기는 각각 루프백 포트 18220, 18221, 18222를 사용합니다.

   ```powershell
   node demo/run-recipient-isolation.mjs --baseline $baselineJar --candidate $candidateJar `
       --database-container $name --output $env:TEMP | Tee-Object isolation-results.jsonl
   ```

4. 결과에서 `round: 0`인 예열을 제외합니다. `condition`별 `bP95Ms` 다섯 값의 중앙값과 범위를 비교합니다. 이 값은 API 응답의 `acceptedAt`과 로컬 수신기가 기록한 요청 도착 시각의 차이입니다. 회차당 B가 6건이라 최근접 순위 방식의 p95는 그 회차의 최댓값입니다. `aCompleted`, `bCompleted`, `errors`로 양쪽 작업 결과를 확인합니다. `claimQueries`는 해당 회차에 관찰된 선점 쿼리 호출 수입니다.

5. 강제 종료 후 복구를 검증하려면 아래 명령을 실행합니다. 전달을 받은 수신기를 유지한 채 Worker를 강제 종료하고 재시작합니다. 같은 전달 ID가 다시 도착하고, lease 만료 뒤에 완료 이력 한 건이 기록되는지 확인합니다.

   ```powershell
   node demo/run-recipient-isolation.mjs --baseline $baselineJar --candidate $candidateJar --crash-only `
       --database-container $name --output $env:TEMP
   docker stop $name
   ```
