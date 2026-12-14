package apexrun

build: hostIntegration: suites: [
	"replay",
	"check-boot",
	"check-duel",
	"check-finish",
	"check-leaderboard-access",
	"check-online",
	"check-touch",
	"visual",
	// Last: it copies a database per case on the stack's own server, and no
	// suite after it shares the server with that work.
	"check-mecha-native",
]
