import SwiftUI

/// Building blocks for the onboarding screens: black pages, one bold title,
/// big fields, and full-width pill buttons, in the Mono theme.

/// Full-width pill button. `.primary` is the one obvious next step (white on
/// black); `.secondary` sits under it as a quieter gray pill.
struct PillButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary }
    var kind: Kind = .primary

    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 17, weight: .semibold))
            .frame(maxWidth: .infinity, minHeight: 54)
            .foregroundStyle(foreground)
            .background(background, in: Capsule())
            .opacity(configuration.isPressed ? 0.75 : 1)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
            .contentShape(Capsule())
    }

    private var foreground: Color {
        switch kind {
        case .primary: isEnabled ? MonoTheme.onAccent : MonoTheme.secondary
        case .secondary: isEnabled ? MonoTheme.primary : MonoTheme.secondary
        }
    }

    private var background: Color {
        switch kind {
        case .primary: isEnabled ? MonoTheme.accent : MonoTheme.chipFill
        case .secondary: MonoTheme.chipFill
        }
    }
}

extension ButtonStyle where Self == PillButtonStyle {
    static var pill: PillButtonStyle { PillButtonStyle(kind: .primary) }
    static var secondaryPill: PillButtonStyle { PillButtonStyle(kind: .secondary) }
}

/// OpenReel's mark: two tilted cards, the front one with a play triangle cut
/// out, like a stack of videos in a feed. Drawn, so it needs no image asset.
struct OpenReelMark: View {
    var size: CGFloat = 64

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
                .fill(MonoTheme.primary.opacity(0.28))
                .frame(width: size * 0.82, height: size)
                .rotationEffect(.degrees(12))
                .offset(x: size * 0.16)
            RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
                .fill(MonoTheme.primary)
                .frame(width: size * 0.82, height: size)
                .overlay {
                    Image(systemName: "play.fill")
                        .font(.system(size: size * 0.36, weight: .black))
                        .foregroundStyle(MonoTheme.background)
                        .offset(x: size * 0.03)
                }
                .rotationEffect(.degrees(-6))
                .offset(x: -size * 0.06)
        }
        .frame(width: size * 1.2, height: size * 1.15)
        .accessibilityHidden(true)
    }
}

/// A large single-line field with an underline, for a handle or a server.
struct OnboardingField: View {
    let placeholder: String
    @Binding var text: String
    var onSubmit: () -> Void

    @FocusState private var isFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            TextField("", text: $text, prompt: Text(placeholder).foregroundStyle(MonoTheme.secondary))
                .font(.system(size: 22, weight: .medium))
                .foregroundStyle(MonoTheme.primary)
                .tint(MonoTheme.primary)
                .textContentType(.username)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .submitLabel(.go)
                .focused($isFocused)
                .onSubmit(onSubmit)
                .accessibilityLabel(placeholder)
            Rectangle()
                .fill(isFocused ? MonoTheme.primary : MonoTheme.progressTrack)
                .frame(height: isFocused ? 2 : 1)
                .animation(.easeOut(duration: 0.15), value: isFocused)
        }
        .onAppear { isFocused = true }
    }
}

/// Waiting for the browser handoff (with Cancel), or the last error.
struct OnboardingStatus: View {
    var isWorking: Bool
    var message: String?
    var onCancel: () -> Void

    var body: some View {
        if isWorking {
            HStack(spacing: 10) {
                ProgressView().tint(MonoTheme.primary)
                Text("Connecting to your server…")
                    .foregroundStyle(MonoTheme.secondary)
                Spacer()
                Button("Cancel", action: onCancel)
                    .fontWeight(.semibold)
                    .foregroundStyle(MonoTheme.primary)
            }
            .font(.subheadline)
        } else if let message {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.circle.fill")
                Text(message)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .font(.subheadline)
            .foregroundStyle(Color(red: 1, green: 0.36, blue: 0.4))
            .accessibilityElement(children: .combine)
        }
    }
}

/// A one-question screen: a big title, a line of explanation, one field, and
/// a Continue pill pinned above the keyboard.
struct OnboardingFormScreen<Footer: View>: View {
    let title: String
    let subtitle: String
    let placeholder: String
    @Binding var text: String
    var isWorking: Bool
    var message: String?
    var onCancel: () -> Void
    var onSubmit: () -> Void
    @ViewBuilder var footer: Footer

    private var canSubmit: Bool {
        !isWorking && !text.trimmingCharacters(in: .whitespaces).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .font(.system(size: 34, weight: .heavy))
                .foregroundStyle(MonoTheme.primary)
                .accessibilityAddTraits(.isHeader)
            Text(subtitle)
                .font(.body)
                .foregroundStyle(MonoTheme.secondary)
                .padding(.top, 8)
            OnboardingField(placeholder: placeholder, text: $text, onSubmit: submit)
                .disabled(isWorking)
                .padding(.top, 36)
            OnboardingStatus(isWorking: isWorking, message: message, onCancel: onCancel)
                .padding(.top, 16)
            Spacer(minLength: 24)
            footer
            Button("Continue", action: submit)
                .buttonStyle(.pill)
                .disabled(!canSubmit)
                .padding(.top, 12)
        }
        .padding(.horizontal, 24)
        .padding(.top, 8)
        .padding(.bottom, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(MonoTheme.background.ignoresSafeArea())
        .navigationBarTitleDisplayMode(.inline)
    }

    private func submit() {
        guard canSubmit else { return }
        onSubmit()
    }
}
