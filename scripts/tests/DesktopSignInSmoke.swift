import Foundation

@main
struct DesktopSignInSmoke {
    static func main() throws {
        let client = "12345-fixture.apps.googleusercontent.com"
        let state = try GoogleOAuthFlow.randomValue()
        let redirect = try GoogleOAuthFlow.redirectURI(clientID: client)
        func result(_ query: String, workspace: Bool = true) throws -> (code: String, firebaseUID: String?, googleSubject: String?) {
            try GoogleOAuthFlow.authorizationResult(callbackURL: URL(string: redirect + "?" + query)!,
                clientID: client, expectedState: state, allowsWorkspaceAccount: workspace)
        }
        let direct = try GoogleOAuthFlow.authorizationURL(clientID: client, verifier: "fixture-verifier", state: state, nonce: "fixture-nonce")
        let directItems = URLComponents(url: direct, resolvingAgainstBaseURL: false)!.queryItems!
        precondition(direct.host == "accounts.google.com" && directItems.contains(URLQueryItem(name: "prompt", value: "select_account")))
        precondition(!directItems.contains { $0.name == "login_hint" })
        let bound = try result("state=\(state).fixture-user.10001&code=fixture-code")
        precondition(bound.code == "fixture-code" && bound.firebaseUID == "fixture-user" && bound.googleSubject == "10001")
        let chosen = try result("state=\(state)&code=fixture-code", workspace: false)
        precondition(chosen.firebaseUID == nil && chosen.googleSubject == nil)

        func rejects(_ work: () throws -> Void) {
            do { try work(); preconditionFailure("Accepted an invalid account handoff") } catch { }
        }
        rejects { _ = try result("state=other.fixture-user.10001&code=fixture-code") }
        rejects { _ = try result("state=\(state)..10001&code=fixture-code") }
        rejects { _ = try result("state=\(state).fixture-user.10001&code=fixture-code", workspace: false) }
        rejects { _ = try result("state=\(state)&state=\(state)&code=fixture-code") }
        do {
            _ = try result("state=\(state).fixture-user.10001&error=login_required")
            preconditionFailure("Silent Google failure did not request the chooser")
        } catch GoogleLoginError.interactionRequired { }

        let now = Date()
        let nonce = try GoogleOAuthFlow.randomValue()
        let claims: [String: Any] = ["nonce": nonce, "iss": "https://accounts.google.com", "aud": client, "sub": "10001",
                                     "iat": now.timeIntervalSince1970, "exp": now.addingTimeInterval(300).timeIntervalSince1970]
        func segment(_ object: [String: Any]) throws -> String {
            GoogleOAuthFlow.base64URL(try JSONSerialization.data(withJSONObject: object))
        }
        let token = try segment(["alg": "RS256"]) + "." + segment(claims) + ".synthetic"
        try GoogleOAuthFlow.validateIDTokenClaims(token, clientID: client, nonce: nonce, expectedSubject: "10001", now: now)
        rejects { try GoogleOAuthFlow.validateIDTokenClaims(token, clientID: client, nonce: nonce, expectedSubject: "10002", now: now) }
        rejects { try GoogleOAuthFlow.validateIDTokenClaims(token, clientID: client, nonce: nonce, now: now.addingTimeInterval(301)) }
        print("Desktop OAuth callback, silent fallback and account binding passed")
    }
}
