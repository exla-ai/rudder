import AuthenticationServices
import SwiftUI

enum Theme {
    static let background = Color("AccentColor")
    static let ink = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.93, green: 0.92, blue: 0.90, alpha: 1)
            : UIColor(red: 0.09, green: 0.09, blue: 0.10, alpha: 1)
    })
    static let muted = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 0.62, alpha: 1)
            : UIColor(white: 0.42, alpha: 1)
    })
    static let card = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 0.12, green: 0.12, blue: 0.13, alpha: 1)
            : UIColor.white
    })
    static let hairline = Color(UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(white: 1, alpha: 0.10)
            : UIColor(white: 0, alpha: 0.08)
    })
}

struct SignInView: View {
    @Bindable var session: Session
    @State private var code = ""
    @FocusState private var codeFocused: Bool
    @State private var showMoreOptions = false
    @State private var showCode = false
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            Theme.background.ignoresSafeArea()
            GeometryReader { proxy in
                ScrollView {
                    VStack(spacing: 0) {
                        Spacer(minLength: 48)
                        RudderMark()
                            .frame(width: 72, height: 72)
                            .padding(.bottom, 24)
                        Text("Rudder")
                            .font(.system(size: 34, weight: .semibold, design: .default))
                            .foregroundStyle(Theme.ink)
                        Text("Your coding agents, wherever you are.")
                            .font(.system(size: 17))
                            .foregroundStyle(Theme.muted)
                            .multilineTextAlignment(.center)
                            .padding(.top, 8)
                        Spacer(minLength: 40)
                        VStack(spacing: 12) {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                session.signIn(provider: "google")
                            } label: {
                                HStack(spacing: 10) {
                                    GoogleG().frame(width: 18, height: 18)
                                    Text("Continue with Google")
                                        .font(.system(size: 17, weight: .semibold))
                                }
                                .frame(maxWidth: .infinity, minHeight: 54)
                                .foregroundStyle(Theme.ink)
                                .background(Theme.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.hairline))
                            }
                            .buttonStyle(.plain)
                            .disabled(session.signingIn)
                            .accessibilityLabel("Continue with Google")

                            // The system's own button, the same size as Google's.
                            SignInWithAppleButton(.continue) { request in
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                session.prepareAppleSignIn(request)
                            } onCompletion: { result in
                                session.finishAppleSignIn(result)
                            }
                            .signInWithAppleButtonStyle(colorScheme == .dark ? .white : .black)
                            .frame(maxWidth: .infinity)
                            .frame(height: 54)
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .disabled(session.signingIn)

                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    showMoreOptions.toggle()
                                    if !showMoreOptions {
                                        showCode = false
                                        codeFocused = false
                                    }
                                }
                            } label: {
                                HStack(spacing: 6) {
                                    Text(showMoreOptions ? "Fewer sign-in options" : "More sign-in options")
                                        .font(.system(size: 15, weight: .medium))
                                    Image(systemName: showMoreOptions ? "chevron.up" : "chevron.down")
                                        .font(.system(size: 12, weight: .semibold))
                                }
                                .foregroundStyle(Theme.muted)
                                .frame(minHeight: 44)
                            }
                            .buttonStyle(.plain)
                            .disabled(session.signingIn)
                            .accessibilityLabel(showMoreOptions ? "Fewer sign-in options" : "More sign-in options")

                            if showMoreOptions {
                                VStack(spacing: 10) {
                                    Button {
                                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                        session.signIn(provider: "github")
                                    } label: {
                                        Text("Continue with GitHub")
                                            .font(.system(size: 16, weight: .medium))
                                            .frame(maxWidth: .infinity, minHeight: 50)
                                            .foregroundStyle(Theme.ink)
                                            .background(Theme.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.hairline))
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(session.signingIn)

                                    if showCode {
                                        VStack(alignment: .leading, spacing: 8) {
                                            Text("Code from `rudder cloud app` on your laptop")
                                                .font(.system(size: 13))
                                                .foregroundStyle(Theme.muted)
                                            HStack(spacing: 10) {
                                                TextField("ABCD-EFGH", text: $code)
                                                    .font(.system(size: 20, weight: .semibold, design: .monospaced))
                                                    .textInputAutocapitalization(.characters)
                                                    .autocorrectionDisabled()
                                                    .focused($codeFocused)
                                                    .submitLabel(.go)
                                                    .onSubmit { Task { await session.pair(code: code) } }
                                                    .padding(.horizontal, 14)
                                                    .frame(minHeight: 50)
                                                    .background(Theme.card, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.hairline))
                                                    .accessibilityLabel("Pairing code")
                                                Button {
                                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                                    codeFocused = false
                                                    Task { await session.pair(code: code) }
                                                } label: {
                                                    Text("Pair")
                                                        .font(.system(size: 16, weight: .semibold))
                                                        .frame(minWidth: 72, minHeight: 50)
                                                        .foregroundStyle(Theme.background)
                                                        .background(Theme.ink, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                                }
                                                .buttonStyle(.plain)
                                                .disabled(session.signingIn || code.trimmingCharacters(in: .whitespaces).count < 8)
                                            }
                                        }
                                        .padding(.top, 4)
                                    } else {
                                        Button("Pair with a code from your laptop") {
                                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                            withAnimation(.easeInOut(duration: 0.2)) {
                                                showCode = true
                                            }
                                            codeFocused = true
                                        }
                                        .font(.system(size: 14, weight: .medium))
                                        .foregroundStyle(Theme.muted)
                                        .frame(minHeight: 44)
                                    }
                                }
                                .transition(.opacity.combined(with: .move(edge: .top)))
                            }

                            if let error = session.errorMessage {
                                HStack(alignment: .top, spacing: 8) {
                                    Image(systemName: "exclamationmark.circle.fill")
                                        .font(.system(size: 15))
                                        .foregroundStyle(.red)
                                        .padding(.top, 1)
                                    Text(error)
                                        .font(.system(size: 14))
                                        .foregroundStyle(Theme.ink)
                                        .multilineTextAlignment(.leading)
                                    Spacer(minLength: 0)
                                }
                                .padding(12)
                                .background(Color.red.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .padding(.top, 4)
                            }
                        }
                        // A phone-sized column on iPad, not buttons a screen wide.
                        .frame(maxWidth: 420)
                        .padding(.horizontal, 24)
                        .padding(.bottom, 28)
                    }
                    .frame(maxWidth: .infinity, minHeight: proxy.size.height)
                }
                .scrollBounceBehavior(.basedOnSize)
                .scrollDismissesKeyboard(.interactively)
            }
            if session.signingIn {
                HStack(spacing: 12) {
                    ProgressView()
                    Text("Signing in…")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(Theme.ink)
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 14)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }
        }
    }
}

/// The Rudder logo (the Helm mark from the site and the app icon).
struct RudderMark: View {
    var body: some View {
        Image("Logo")
            .resizable()
            .interpolation(.high)
            .aspectRatio(contentMode: .fit)
            .accessibilityHidden(true)
    }
}

/// Google's "G", drawn so no image asset is needed.
struct GoogleG: View {
    var body: some View {
        Canvas { context, size in
            let rect = CGRect(origin: .zero, size: size).insetBy(dx: size.width * 0.06, dy: size.height * 0.06)
            let center = CGPoint(x: rect.midX, y: rect.midY)
            let radius = rect.width / 2
            let line = rect.width * 0.2
            func arc(_ from: Double, _ to: Double, _ color: Color) {
                var path = Path()
                path.addArc(center: center, radius: radius - line / 2, startAngle: .degrees(from), endAngle: .degrees(to), clockwise: false)
                context.stroke(path, with: .color(color), lineWidth: line)
            }
            arc(-40, 45, Color(red: 0.26, green: 0.52, blue: 0.96))
            arc(45, 135, Color(red: 0.20, green: 0.66, blue: 0.33))
            arc(135, 200, Color(red: 0.98, green: 0.74, blue: 0.02))
            arc(200, 320, Color(red: 0.92, green: 0.26, blue: 0.21))
            var bar = Path()
            bar.addRect(CGRect(x: center.x, y: center.y - line / 2, width: radius, height: line))
            context.fill(bar, with: .color(Color(red: 0.26, green: 0.52, blue: 0.96)))
        }
    }
}
